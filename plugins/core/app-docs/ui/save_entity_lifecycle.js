// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Schema, catalog, and editor-config refreshes plus split-pane sibling synchronization after saves.
 */

import { evictRemoteEntityBlocksCache } from "./app_docs_runtime.js";
import { cloneNomFile } from "./editor_model.js";
import { syncRenderedLinkChipsInPane } from "./external_conflict_sync.js";
import { normalizeEditorConfig } from "./raw_editor_editing.js";
import { isPaneNomDirty } from "./save_queue.js";
import { getActiveWindowView } from "./workspace_model.js";

const ENTITY_CATALOG_PAGE_LIMIT = 200;
const MAX_ENTITY_CATALOG_PAGES = 1_250;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Applies normalized `global:editor` options and refreshes Raw editor visuals on all mounted panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Record<string, unknown> | null | undefined} rawSection Raw `editor` settings map.
 */
export function applyEditorConfig(runtime, controllers, rawSection) {
    runtime.state.editorConfig = normalizeEditorConfig(rawSection);
    runtime.editorSettings?.sync();
    for (const pane of runtime.getMountedPanes()) {
        controllers.save.syncRawEditorVisuals({}, pane.paneId);
    }
}

/**
 * Fetches the active compiled `STRAT-RULESET 0.5.0` schema projection from core and updates UI selectors.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function refreshActiveSchema(runtime, controllers) {
    const { state, transport } = runtime;
    if (typeof transport.getActiveSchema !== "function") {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    try {
        const fetched = await transport.getActiveSchema();
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        state.activeSchema = fetched;
        controllers.explorer.rebuildLookupAndSelectors();
    } catch {
        // Retain prior activeSchema on transient schema fetch error.
    }
}

/**
 * Reloads entity, folder, and file catalogs from the backend while discarding stale cross-vault responses.
 * Uses the single-RPC untruncated `getVaultSnapshot` endpoint (or an optional preloaded snapshot)
 * and falls back to paginated `listEntitiesPage` scanning for minimal test transports.
 * Intended strictly for controlled full resynchronization (event gaps, SSE reconnect, index rebuild).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {VaultSnapshot | null} [preloadedSnapshot] Optional fresh snapshot already fetched by the shell.
 * @returns {Promise<void>}
 */
export async function refreshCatalogAndStats(runtime, controllers, preloadedSnapshot = null) {
    const { state, transport } = runtime;
    const capturedGeneration = state.vaultGeneration;
    const isStale = () => runtime.disposed || state.vaultGeneration !== capturedGeneration;

    /** @type {Array<EntitySummary>} */
    let entities = [];
    let folders = state.vaultFolders;
    let vaultFiles = state.vaultFiles;
    /** @type {IndexHealthStatus | null} */
    let nextIndexHealthStatus = null;

    if (preloadedSnapshot && typeof preloadedSnapshot === "object") {
        entities = Array.isArray(preloadedSnapshot.entities) ? preloadedSnapshot.entities : [];
        folders = Array.isArray(preloadedSnapshot.folders) ? preloadedSnapshot.folders : [];
        vaultFiles = Array.isArray(preloadedSnapshot.files) ? preloadedSnapshot.files : [];
        if (typeof preloadedSnapshot.indexHealth?.status === "string") {
            nextIndexHealthStatus = preloadedSnapshot.indexHealth.status;
        }
    } else if (typeof transport.getVaultSnapshot === "function") {
        const snapshot = await transport.getVaultSnapshot();
        if (isStale()) {
            return;
        }
        entities = Array.isArray(snapshot?.entities) ? snapshot.entities : [];
        folders = Array.isArray(snapshot?.folders) ? snapshot.folders : [];
        vaultFiles = Array.isArray(snapshot?.files) ? snapshot.files : [];
        if (typeof snapshot?.indexHealth?.status === "string") {
            nextIndexHealthStatus = snapshot.indexHealth.status;
        }
    } else {
        const fetchedEntities = await fetchAllCatalogEntitiesFallback(transport, isStale);
        if (fetchedEntities === null || isStale()) {
            return;
        }
        entities = fetchedEntities;
        if (typeof transport.listFolders === "function") {
            folders = await transport.listFolders();
            if (isStale()) {
                return;
            }
        }
        if (typeof transport.listVaultFiles === "function") {
            vaultFiles = await transport.listVaultFiles();
            if (isStale()) {
                return;
            }
        }
    }

    state.allEntities = entities;
    state.vaultFolders = folders;
    state.vaultFiles = vaultFiles;
    if (nextIndexHealthStatus !== null) {
        state.lastIndexHealthStatus = nextIndexHealthStatus;
    }
    controllers.explorer.rebuildLookupAndSelectors();
    void controllers.bookmarksTags?.loadVaultFileTags?.();
    for (const pane of runtime.getVisiblePanes()) {
        if (!pane.rawMode && pane.activeDetail !== null) {
            syncRenderedLinkChipsInPane(pane, state.entityLookup);
        }
    }
    controllers.explorer.invalidateUnlinkedMentions?.(null);
    if (runtime.getVisiblePanes().some((pane) => pane.drawers.search !== null)) {
        await controllers.explorer.applySearchAndFilter();
        if (isStale()) {
            return;
        }
    }
    controllers.navigation.syncWindowShellMeta();
}

/**
 * Coalesces concurrent full catalog resync requests so at most one full reload runs at a time
 * and bursts collapse into a single trailing resync pass.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {VaultSnapshot | null} [preloadedSnapshot] Optional fresh snapshot for the first pass.
 * @returns {Promise<void>}
 */
export function runCoalescedCatalogResync(runtime, controllers, preloadedSnapshot = null) {
    const { state } = runtime;
    if (state.catalogResyncInFlight !== null && state.catalogResyncInFlight !== undefined) {
        state.catalogResyncQueued = true;
        return state.catalogResyncInFlight;
    }
    let nextSnapshot = preloadedSnapshot;
    const runLoop = async () => {
        do {
            state.catalogResyncQueued = false;
            const capturedGeneration = state.vaultGeneration;
            const passSnapshot = nextSnapshot;
            nextSnapshot = null;
            await refreshCatalogAndStats(runtime, controllers, passSnapshot);
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                state.catalogResyncQueued = false;
                break;
            }
        } while (state.catalogResyncQueued);
    };
    const promise = runLoop().finally(() => {
        if (state.catalogResyncInFlight === promise) {
            state.catalogResyncInFlight = null;
        }
    });
    state.catalogResyncInFlight = promise;
    return promise;
}

/**
 * Loads `global:editor` settings via plugin settings API and applies them.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function refreshEditorConfig(runtime, controllers) {
    const capturedGeneration = runtime.state.vaultGeneration;
    let section = null;
    let hasSource = false;
    try {
        if (typeof runtime.settingsApi?.get === "function") {
            hasSource = true;
            const fetched = await runtime.settingsApi.get(null, { global: "editor" });
            if (fetched && typeof fetched === "object") {
                section = /** @type {Record<string, unknown>} */ (fetched);
            }
        }
    } catch {
        return;
    }
    if (!hasSource || runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
        return;
    }
    applyEditorConfig(runtime, controllers, section);
}

/**
 * Loads `global:history` settings via plugin settings API and syncs Editor settings.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @returns {Promise<void>}
 */
export async function refreshHistoryConfig(runtime) {
    const { settingsApi, state } = runtime;
    const capturedGeneration = state.vaultGeneration;
    if (typeof settingsApi?.get !== "function") {
        return;
    }
    try {
        const section = await settingsApi.get(null, { global: "history" });
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !section ||
            typeof section !== "object"
        ) {
            return;
        }
        const raw = /** @type {Record<string, unknown>} */ (section);
        state.historyConfig = {
            enabled: typeof raw.enabled === "boolean" ? raw.enabled : state.historyConfig.enabled,
            maxAgeDays:
                typeof raw.max_age_days === "number" && Number.isFinite(raw.max_age_days)
                    ? raw.max_age_days
                    : state.historyConfig.maxAgeDays,
            maxEntriesPerDocument:
                typeof raw.max_entries_per_document === "number" &&
                Number.isFinite(raw.max_entries_per_document)
                    ? raw.max_entries_per_document
                    : state.historyConfig.maxEntriesPerDocument,
            maxTotalBytes:
                typeof raw.max_total_bytes === "number" && Number.isFinite(raw.max_total_bytes)
                    ? raw.max_total_bytes
                    : state.historyConfig.maxTotalBytes,
        };
        runtime.editorSettings?.syncHistoryConfig?.(state.historyConfig);
    } catch {
        // Keep defaults when history section is absent.
    }
}

/**
 * Toggles `editor.word_wrap` in `vault_shared` (or `device` when no vault is open, or locally
 * when `settingsApi` is absent) and updates all mounted Raw editors.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function toggleRawWordWrap(runtime, controllers) {
    const nextWordWrap = !Boolean(runtime.state.editorConfig.wordWrap);
    const toggleSeq = (runtime.state.wordWrapToggleSeq ?? 0) + 1;
    runtime.state.wordWrapToggleSeq = toggleSeq;
    applyEditorConfig(runtime, controllers, {
        ...runtime.state.editorConfig,
        wordWrap: nextWordWrap,
    });
    const { settingsApi } = runtime;
    if (typeof settingsApi?.set !== "function") {
        return;
    }
    const bucket =
        typeof runtime.shell?.getVaultSnapshot === "function" &&
        runtime.shell.getVaultSnapshot() === null
            ? "device"
            : "vault_shared";
    const capturedGeneration = runtime.state.vaultGeneration;
    try {
        const snapshot = await settingsApi.set("word_wrap", nextWordWrap, {
            bucket,
            global: "editor",
        });
        if (
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            runtime.state.wordWrapToggleSeq !== toggleSeq
        ) {
            return;
        }
        const updatedEntries =
            snapshot && typeof snapshot === "object"
                ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                : null;
        if (updatedEntries && typeof updatedEntries === "object") {
            applyEditorConfig(
                runtime,
                controllers,
                /** @type {Record<string, unknown>} */ (updatedEntries)
            );
        }
    } catch (error) {
        if (
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            runtime.state.wordWrapToggleSeq !== toggleSeq
        ) {
            return;
        }
        const message =
            error instanceof Error && error.message.length > 0
                ? error.message
                : "Could not save word wrap setting.";
        controllers.save.setNotice(message, "error");
        await refreshEditorConfig(runtime, controllers);
    }
}

/**
 * Updates sibling open windows when multiple windows show the same `.nom` entity saved in `sourcePane`.
 * Clean sibling windows refresh immediately; dirty sibling windows surface an external-change banner.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Window that persisted the save.
 * @param {EntityDetail} savedDetail Saved canonical entity detail.
 */
export function syncSiblingPaneAfterEntitySave(runtime, controllers, sourcePane, savedDetail) {
    evictRemoteEntityBlocksCache(runtime, savedDetail.file.entity.id);
    controllers.hoverPreview?.invalidateEntity?.(savedDetail.file.entity.id);
    for (const siblingPane of runtime.getVisiblePanes()) {
        if (siblingPane === sourcePane) {
            continue;
        }
        if (sourcePane.document !== null && siblingPane.document === sourcePane.document) {
            continue;
        }
        const sameEntity =
            siblingPane.activeDetail?.file.entity.id === savedDetail.file.entity.id ||
            siblingPane.activeDetail?.relativePath === savedDetail.relativePath ||
            siblingPane.activeInvalidNom?.relativePath === savedDetail.relativePath;
        if (!sameEntity) {
            continue;
        }
        const siblingPaneId = siblingPane.paneId;
        if (isPaneNomDirty(runtime, siblingPane)) {
            controllers.reactive.showExternalChangeBanner(
                siblingPaneId,
                "This file was updated in another window. Unsaved local edits are preserved.",
                {
                    deleted: false,
                    entityId: savedDetail.file.entity.id,
                    relativePath: savedDetail.relativePath,
                }
            );
            continue;
        }
        siblingPane.activeDetail = savedDetail;
        siblingPane.activeInvalidNom = null;
        siblingPane.activeNomDiagnostic = null;
        siblingPane.activeLayer2Validation = savedDetail.validation ?? null;
        siblingPane.activeRulesetErrors = savedDetail.rulesetErrors ?? [];
        siblingPane.draftFile = cloneNomFile(savedDetail.file);
        siblingPane.draftTitle = null;
        siblingPane.lastSavedRawSource = savedDetail.rawNom;
        siblingPane.inlineTarget = null;
        siblingPane.inlineOriginFile = null;
        siblingPane.inlineAutoSaved = false;
        const siblingView = getActiveWindowView(runtime.state.workspace, siblingPaneId);
        if (siblingView !== null && siblingView.vaultFilePath === savedDetail.relativePath) {
            siblingView.entityId = savedDetail.file.entity.id;
            siblingView.vaultFilePath = null;
        }
        controllers.reactive.hideExternalChangeBanner(siblingPaneId);
        controllers.renderer.renderActiveWorkspace(siblingPaneId, { syncRawText: true });
    }
}

/**
 * Updates sibling open windows when `sourcePane` saved an invalid `.nom` file also open elsewhere.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Window that persisted the invalid `.nom` save.
 * @param {OpenedInvalidNomFile} invalidPayload Saved invalid `.nom` descriptor.
 */
export function syncSiblingPaneAfterInvalidNomSave(runtime, controllers, sourcePane, invalidPayload) {
    for (const siblingPane of runtime.getVisiblePanes()) {
        if (siblingPane === sourcePane) {
            continue;
        }
        if (sourcePane.document !== null && siblingPane.document === sourcePane.document) {
            continue;
        }
        const sameFile =
            siblingPane.activeDetail?.relativePath === invalidPayload.relativePath ||
            siblingPane.activeInvalidNom?.relativePath === invalidPayload.relativePath;
        if (!sameFile) {
            continue;
        }
        const siblingPaneId = siblingPane.paneId;
        if (isPaneNomDirty(runtime, siblingPane)) {
            controllers.reactive.showExternalChangeBanner(
                siblingPaneId,
                "This file was updated in another window. Unsaved local edits are preserved.",
                {
                    deleted: false,
                    entityId: null,
                    relativePath: invalidPayload.relativePath,
                }
            );
            continue;
        }
        controllers.renderer.disposeActiveDisplayView(siblingPaneId);
        siblingPane.activeDetail = null;
        siblingPane.activeLayer2Validation = null;
        siblingPane.activeRulesetErrors = [];
        siblingPane.draftFile = null;
        siblingPane.draftTitle = null;
        siblingPane.inlineTarget = null;
        siblingPane.inlineOriginFile = null;
        siblingPane.inlineAutoSaved = false;
        siblingPane.activeInvalidNom = invalidPayload;
        siblingPane.activeNomDiagnostic = invalidPayload.diagnostic;
        siblingPane.rawMode = true;
        const siblingView = getActiveWindowView(runtime.state.workspace, siblingPaneId);
        if (siblingView !== null) {
            siblingView.entityId = null;
            siblingView.vaultFilePath = invalidPayload.relativePath;
            siblingView.highlightedBlockId = null;
        }
        controllers.reactive.hideExternalChangeBanner(siblingPaneId);
        controllers.renderer.renderActiveWorkspace(siblingPaneId, { syncRawText: true });
    }
}

/**
 * Updates sibling open windows when multiple windows show the same raw text vault file saved in `sourcePane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Window that persisted the save.
 * @param {{ content: string, relativePath: string, revision: string, sizeBytes: number }} saved Saved raw text file DTO.
 */
export function syncSiblingPaneAfterRawTextSave(runtime, controllers, sourcePane, saved) {
    for (const siblingPane of runtime.getVisiblePanes()) {
        if (siblingPane === sourcePane) {
            continue;
        }
        if (sourcePane.document !== null && siblingPane.document === sourcePane.document) {
            continue;
        }
        if (
            siblingPane.activeVaultFile?.kind !== "raw_text" ||
            siblingPane.activeVaultFile.relativePath !== saved.relativePath
        ) {
            continue;
        }
        const siblingPaneId = siblingPane.paneId;
        if (siblingPane.rawTextEditor?.isDirty()) {
            controllers.reactive.showExternalChangeBanner(
                siblingPaneId,
                "This file was updated in another window. Unsaved local edits are preserved.",
                {
                    deleted: false,
                    entityId: null,
                    relativePath: saved.relativePath,
                }
            );
            continue;
        }
        siblingPane.activeVaultFile = {
            ...siblingPane.activeVaultFile,
            content: saved.content,
            revision: saved.revision,
            sizeBytes: saved.sizeBytes,
        };
        controllers.reactive.hideExternalChangeBanner(siblingPaneId);
        controllers.renderer.renderActiveVaultFilePane(siblingPaneId);
    }
}

/**
 * Fallback catalog entity loader used only when a transport adapter does not expose
 * `getVaultSnapshot`: paginates `listEntitiesPage` without hitting the 200-entity cap, falling
 * back to `listEntities({})` solely for minimal legacy test mocks.
 * @param {ScopedPluginTransport} transport Active plugin-scoped transport.
 * @param {() => boolean} isStale Stale vault-generation or disposal predicate.
 * @returns {Promise<Array<EntitySummary> | null>}
 */
async function fetchAllCatalogEntitiesFallback(transport, isStale) {
    if (typeof transport.listEntitiesPage === "function") {
        /** @type {Array<EntitySummary>} */
        const collected = [];
        /** @type {string | null} */
        let cursor = null;
        /** @type {number | null} */
        let offset = null;
        let previousOffset = 0;
        for (let pageIndex = 0; pageIndex < MAX_ENTITY_CATALOG_PAGES; pageIndex += 1) {
            /** @type {EntityFilter} */
            const filter = { limit: ENTITY_CATALOG_PAGE_LIMIT };
            if (cursor !== null) {
                filter.cursor = cursor;
            } else if (offset !== null) {
                filter.offset = offset;
            }
            const page = await transport.listEntitiesPage(filter);
            if (isStale()) {
                return null;
            }
            const items = Array.isArray(page?.items) ? page.items : [];
            for (const item of items) {
                collected.push(item);
            }
            if (!page?.hasMore || items.length === 0) {
                break;
            }
            if (typeof page.nextCursor === "string" && page.nextCursor.length > 0) {
                if (page.nextCursor === cursor) {
                    break;
                }
                cursor = page.nextCursor;
                offset = null;
                previousOffset = collected.length;
            } else if (
                typeof page.nextOffset === "number" &&
                Number.isSafeInteger(page.nextOffset) &&
                page.nextOffset > previousOffset
            ) {
                cursor = null;
                offset = page.nextOffset;
                previousOffset = page.nextOffset;
            } else {
                break;
            }
        }
        return collected;
    }
    if (typeof transport.listEntities === "function") {
        const listed = await transport.listEntities({});
        if (isStale()) {
            return null;
        }
        return Array.isArray(listed) ? listed : [];
    }
    return [];
}
