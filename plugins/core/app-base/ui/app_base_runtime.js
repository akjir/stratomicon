// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Monomorphic runtime state creation and full lifecycle teardown for `app-base`.
 */

import { createLinkAutocomplete } from "./autocomplete.js";
import { createDocumentStore } from "./document_store.js";
import { DEFAULT_EDITOR_CONFIG } from "./raw_editor_editing.js";
import { buildQuickSwitcherDom } from "./workspace_dom.js";
import { createTabWorkspace } from "./workspace_model.js";
import { createWorkspacePaneRuntime } from "./workspace_pane_state.js";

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

    /** @type {AppBaseState} */
    const state = {
        activeSchema: null,
        allEntities: [],
        backlinksFilter: "",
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
        outgoingFilter: "",
        outlineFilter: "",
        pendingActiveEntityRefresh: false,
        pendingActiveFileRefresh: false,
        pendingActiveLinksRefresh: false,
        pendingFullCatalogResync: false,
        quickSwitcherCandidates: [],
        quickSwitcherIndex: 0,
        quickSwitcherOpen: false,
        reactiveRefreshTimerId: null,
        renamingFilePath: null,
        renamingFolderPath: null,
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
        splitRatio: 0.5,
        stats: null,
        syncConflicts: [],
        vaultFiles: [],
        vaultFolders: [],
        vaultGeneration: 0,
        workspace: createTabWorkspace(),
    };

    const panes = {
        left: createWorkspacePaneRuntime("left"),
        right: createWorkspacePaneRuntime("right"),
    };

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
        backlinks: null,
        files: null,
        outgoing: null,
        outline: null,
        quickSwitcher: buildQuickSwitcherDom(documentObject),
        search: null,
        statsNode: null,
        syncConflictsStatusButton: null,
    };

    /**
     * Resolves a pane runtime by explicit ID or falls back to the currently focused pane.
     * @param {ViewportPaneId | null} [paneId] Optional pane ID.
     * @returns {AppBasePaneRuntime}
     */
    const getPane = (paneId = null) => {
        if (paneId === "right") {
            return panes.right;
        }
        if (paneId === "left") {
            return panes.left;
        }
        return state.workspace.split && state.workspace.focusedPaneId === "right"
            ? panes.right
            : panes.left;
    };

    const getFocusedPane = () => getPane(null);
    const getVisiblePanes = () => (state.workspace.split ? [panes.left, panes.right] : [panes.left]);
    const getMountedPanes = () => {
        const mounted = [];
        if (panes.left.viewport !== null) {
            mounted.push(panes.left);
        }
        if (panes.right.viewport !== null) {
            mounted.push(panes.right);
        }
        return mounted;
    };
    const resolvePaneForNode = (targetNode) => {
        if (
            targetNode &&
            panes.right.container &&
            (panes.right.container === targetNode ||
                (typeof panes.right.container.contains === "function" &&
                    panes.right.container.contains(/** @type {Node} */ (targetNode))))
        ) {
            return panes.right;
        }
        if (
            targetNode &&
            panes.left.container &&
            (panes.left.container === targetNode ||
                (typeof panes.left.container.contains === "function" &&
                    panes.left.container.contains(/** @type {Node} */ (targetNode))))
        ) {
            return panes.left;
        }
        return getFocusedPane();
    };

    const autocomplete = createLinkAutocomplete({
        documentObject,
        getContext: () => {
            const focusedPane = getFocusedPane();
            return {
                activeBlocks:
                    focusedPane.draftFile?.entity.blocks ??
                    focusedPane.activeDetail?.file.entity.blocks ??
                    [],
                activeEntityId: focusedPane.activeDetail?.file.entity.id ?? null,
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
        fileDragController: null,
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
        panes,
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
    for (const pane of [runtime.panes.left, runtime.panes.right]) {
        if (pane.documentUnsubscribe !== null) {
            pane.documentUnsubscribe();
            pane.documentUnsubscribe = null;
        }
        pane.document = null;
        pane.documentKey = null;
        pane.blockDragController?.dispose();
        pane.blockDragController = null;
        for (const disposeListener of pane.disposers) {
            disposeListener();
        }
        pane.disposers.length = 0;
        pane.viewport = null;
        pane.container = null;
    }
    runtime.documentStore?.closeAll();
    runtime.fileDragController?.dispose();
    runtime.fileDragController = null;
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
