// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Monomorphic multi-window runtime state creation and full lifecycle teardown for `app-base`.
 */

import { createLinkAutocomplete } from "./autocomplete.js";
import { createDocumentStore } from "./document_store.js";
import { DEFAULT_EDITOR_CONFIG } from "./raw_editor_editing.js";
import { buildQuickSwitcherDom } from "./workspace_dom.js";
import { createTabWorkspace } from "./workspace_model.js";

const DEFAULT_AUTO_SAVE_DEBOUNCE_MS = 450;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 */

/**
 * Initializes the monomorphic shared runtime object for one `app-base` activation.
 * @param {ShellPluginContext} context Host-supplied plugin activation context.
 * @returns {AppBaseRuntime}
 */
export function createWorkspaceRuntime(context) {
    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const autoSaveDebounceMs =
        Number.isFinite(context.autoSaveDebounceMs) && context.autoSaveDebounceMs >= 0
            ? context.autoSaveDebounceMs
            : DEFAULT_AUTO_SAVE_DEBOUNCE_MS;

    const state = /** @type {AppBaseState} */ (
        /** @type {unknown} */ ({
            activeSchema: null,
            allEntities: [],
            catalogResyncInFlight: null,
            catalogResyncQueued: false,
            collapsedFolders: new Set(),
            editorConfig: { ...DEFAULT_EDITOR_CONFIG },
            entityLookup: new Map(),
            entityPathLookup: new Map(),
            entityRevisions: new Map(),
            fileTree: { files: [], folders: [] },
            filterDirective: "all",
            inFlightSavePromise: null,
            isCommittingRename: false,
            lastIndexHealthStatus: null,
            lastObservedEventSeq: 0,
            pendingActiveEntityRefresh: false,
            pendingActiveFileRefresh: false,
            pendingActiveLinksRefresh: false,
            pendingDefaultOpen: false,
            pendingFullCatalogResync: false,
            quickSwitcherCandidates: [],
            quickSwitcherIndex: 0,
            quickSwitcherOpen: false,
            reactiveRefreshTimerId: null,
            saveQueueTail: Promise.resolve(),
            searchHasMore: false,
            searchLoading: false,
            searchNextCursor: null,
            searchNextOffset: null,
            searchQuery: "",
            searchRequestSeq: 0,
            searchResults: [],
            searchTimerId: null,
            searchTotalCount: 0,
            stats: null,
            syncConflicts: [],
            vaultFiles: [],
            vaultFolders: [],
            vaultGeneration: 0,
            workspace: createTabWorkspace(),
        })
    );

    /** @type {Map<string, AppBasePaneRuntime>} */
    const windows = new Map();

    const documentStore = createDocumentStore({
        getVaultGeneration: () => state.vaultGeneration,
        onInvalidTransition: (result, event, instance) => {
            try {
                const pendingLog = context.log?.warn?.(
                    "document_invalid_transition",
                    {
                        eventType: event.type,
                        fromState: result.fromState,
                        key: instance?.key ?? "",
                        toState: result.toState,
                    },
                    `Ignored invalid document transition ${result.fromState} + ${event.type}.`
                );
                if (pendingLog && typeof pendingLog.catch === "function") {
                    pendingLog.catch(() => {});
                }
            } catch {
                // Diagnostic logging is best-effort and must never throw inside state transitions.
            }
        },
    });

    const elements = {
        quickSwitcher: buildQuickSwitcherDom(documentObject),
        statsNode: null,
        syncConflictsStatusButton: null,
    };

    const getFocusedPane = () => {
        const shellFocused = context.shell.getFocusedWindowId?.() ?? null;
        if (shellFocused !== null && windows.has(shellFocused)) {
            return windows.get(shellFocused) ?? null;
        }
        if (state.workspace.focusedPaneId !== null && windows.has(state.workspace.focusedPaneId)) {
            return windows.get(state.workspace.focusedPaneId) ?? null;
        }
        for (const pane of windows.values()) {
            return pane;
        }
        return null;
    };

    /**
     * Resolves a window runtime by explicit non-empty `paneId`, falling back to the focused
     * `app-base` window only when `paneId == null`.
     * @param {string | null} [paneId] Optional window ID.
     * @returns {AppBasePaneRuntime | null}
     */
    const getPane = (paneId = null) => {
        if (paneId === null || paneId === undefined) {
            return getFocusedPane();
        }
        if (typeof paneId === "string" && paneId.length > 0) {
            return windows.get(paneId) ?? null;
        }
        return null;
    };

    const getVisiblePanes = () => [...windows.values()];
    const getMountedPanes = () => {
        const mounted = [];
        for (const pane of windows.values()) {
            if (pane.viewport !== null) {
                mounted.push(pane);
            }
        }
        return mounted;
    };

    const resolvePaneForNode = (targetNode) => {
        if (targetNode) {
            for (const pane of windows.values()) {
                if (isNodeWithinElement(pane.container, targetNode)) {
                    return pane;
                }
                for (const drawerContainer of Object.values(pane.drawerContainers)) {
                    if (isNodeWithinElement(drawerContainer, targetNode)) {
                        return pane;
                    }
                }
            }
        }
        return getFocusedPane();
    };

    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => {
            const focusedPane = getFocusedPane();
            return {
                activeBlocks:
                    focusedPane?.draftFile?.entity.blocks ??
                    focusedPane?.activeDetail?.file.entity.blocks ??
                    [],
                activeEntityId: focusedPane?.activeDetail?.file.entity.id ?? null,
                entities: state.allEntities,
            };
        },
        globalObject,
    });

    return {
        autoSaveDebounceMs,
        autocomplete,
        configApi: context.config ?? null,
        contextMenuActions: null,
        disposed: false,
        documentObject,
        documentStore,
        editorSettings: null,
        elements,
        filesApi: context.files ?? null,
        getFocusedPane,
        getMountedPanes,
        getPane,
        getVisiblePanes,
        globalObject,
        importPluginModule: context.importPluginModule,
        markSessionStateDirty: () => {
            context.state?.markDirty();
        },
        ownedContainers: new Set([elements.quickSwitcher.quickSwitcherOverlay]),
        pendingWindowSeed: null,
        pluginId: context.plugin?.id ?? "app-base",
        pointerState: {
            pointerDown: false,
            pointerDownTarget: null,
        },
        resolvePaneForNode,
        shell: context.shell,
        state,
        stateApi: context.state ?? null,
        transport: context.transport,
        ui: context.ui ?? null,
        windows,
    };
}

/**
 * Releases all timers, mounted plugin hosts, drag controllers, DOM overlays, listeners, and
 * shell registrations owned by one `app-base` activation.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Array<() => void>} disposers Plugin-level disposer bucket.
 */
export function disposeWorkspaceRuntime(runtime, controllers, disposers) {
    runtime.disposed = true;
    controllers.conflict?.dispose();
    controllers.save?.clearAutoSaveTimer("all");
    controllers.save?.clearRawValidationTimer("all");
    controllers.inline?.clearPendingInlineBlur("all");
    controllers.reactive?.clearReactiveRefreshTimer();
    controllers.renderer?.disposeActiveDisplayView("all");
    controllers.renderer?.disposeActivePluginHost("all");
    for (const pane of runtime.windows.values()) {
        if (pane.documentUnsubscribe !== null) {
            pane.documentUnsubscribe();
            pane.documentUnsubscribe = null;
        }
        pane.document = null;
        pane.documentKey = null;
        pane.blockDragController?.dispose();
        pane.blockDragController = null;
        pane.fileDragController?.dispose();
        pane.fileDragController = null;
        for (const disposeListener of pane.disposers) {
            disposeListener();
        }
        pane.disposers.length = 0;
        pane.viewport = null;
        pane.container = null;
    }
    runtime.windows.clear();
    runtime.documentStore?.closeAll();
    runtime.autocomplete.dispose();
    if (runtime.state.searchTimerId !== null) {
        clearTimeout(runtime.state.searchTimerId);
        runtime.state.searchTimerId = null;
    }
    const quickSwitcherOverlay = runtime.elements.quickSwitcher.quickSwitcherOverlay;
    if (quickSwitcherOverlay.parentNode) {
        quickSwitcherOverlay.parentNode.removeChild(quickSwitcherOverlay);
    }
    for (const disposeItem of disposers) {
        disposeItem();
    }
    disposers.length = 0;
}

/**
 * Returns true when `targetNode` equals or descends from `container`.
 * @param {HTMLElement | null | undefined} container Candidate ancestor element.
 * @param {EventTarget | Node | null} targetNode Candidate descendant node.
 * @returns {boolean}
 */
function isNodeWithinElement(container, targetNode) {
    if (!container || !targetNode) {
        return false;
    }
    return (
        container === targetNode ||
        (typeof container.contains === "function" &&
            container.contains(/** @type {Node} */ (targetNode)))
    );
}
