// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane external-change conflict banners, non-destructive disk reload checks (re-verifying
 * dirty drafts after IPC round-trips), active link refresh, and debounced reactive sync for `app-base`.
 */

import { cloneNomFile, extractTitleFromRelativePath } from "./editor_model.js";
import { recordEntityRevision } from "./save_queue.js";
import { formatErrorMessage } from "./workspace_helpers.js";

const EXTERNAL_CHANGE_CONFLICT_MESSAGE =
    "This file changed outside the editor. Unsaved local edits are preserved.";
const REACTIVE_REFRESH_DEBOUNCE_MS = 50;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBaseExternalConflict} AppBaseExternalConflict
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Clears any scheduled debounced reactive sync timer and resets pending refresh flags.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function clearReactiveRefreshTimer(runtime) {
    const { state } = runtime;
    if (state.reactiveRefreshTimerId !== null) {
        clearTimeout(state.reactiveRefreshTimerId);
        state.reactiveRefreshTimerId = null;
    }
    state.pendingActiveEntityRefresh = false;
    state.pendingActiveFileRefresh = false;
    state.pendingActiveLinksRefresh = false;
}

/**
 * Hides the viewport external-change conflict banner and clears conflict metadata on `paneId` (or `"all"`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId | "all"} [paneId] Target pane ID or `"all"`.
 */
export function hideExternalChangeBanner(runtime, paneId) {
    if (paneId === "all") {
        for (const pane of [runtime.panes.left, runtime.panes.right]) {
            pane.externalChangeConflict = null;
            if (pane.viewport?.externalChangeBanner) {
                pane.viewport.externalChangeBanner.hidden = true;
            }
        }
        return;
    }
    const pane = runtime.getPane(paneId);
    pane.externalChangeConflict = null;
    if (!pane.viewport?.externalChangeBanner) {
        return;
    }
    pane.viewport.externalChangeBanner.hidden = true;
}

/**
 * Returns true when `pane` currently holds unsaved `.nom`, raw `.nom`, or raw-text edits.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @returns {boolean}
 */
export function isPaneDirty(controllers, pane) {
    if (pane.activeVaultFile?.kind === "raw_text") {
        return Boolean(pane.rawTextEditor?.isDirty());
    }
    if (pane.activeDetail !== null || pane.activeInvalidNom !== null) {
        return controllers.save.isPaneNomDirty(pane.paneId);
    }
    return false;
}

/**
 * Refreshes backlinks, outgoing links, Layer 2 diagnostics, and stats for open entities across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function refreshActiveEntityLinks(runtime, controllers) {
    const { state, transport } = runtime;
    if (state.inFlightSavePromise !== null) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.activeDetail === null) {
            continue;
        }
        const activeId = pane.activeDetail.file.entity.id;
        try {
            const refreshed = await transport.getEntity(activeId);
            if (
                runtime.disposed ||
                state.vaultGeneration !== capturedGeneration ||
                pane.activeDetail?.file.entity.id !== activeId
            ) {
                continue;
            }
            pane.activeDetail = {
                ...pane.activeDetail,
                backlinks: refreshed.backlinks,
                outgoingLinks: refreshed.outgoingLinks,
                rulesetErrors: refreshed.rulesetErrors,
                stats: refreshed.stats,
                validation: refreshed.validation,
            };
            pane.activeLayer2Validation = refreshed.validation ?? null;
            pane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
            state.stats = refreshed.stats;
            controllers.save.refreshStatsBar();
            if (!pane.rawMode && pane.inlineTarget === null) {
                controllers.renderer.renderActiveWorkspace(pane.paneId);
            } else {
                controllers.explorer.syncRightPanelViews();
            }
        } catch {
            // Preserve active view state if background reference refresh fails transiently.
        }
    }
}

/**
 * Reloads active `.nom` entities from disk across target or all visible panes, preserving dirty local edits behind banners.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean, paneId?: ViewportPaneId }} [reloadOptions] Reload behavior flags.
 * @returns {Promise<void>}
 */
export async function reloadActiveEntityFromDisk(runtime, controllers, reloadOptions = {}) {
    const force = Boolean(reloadOptions.force);
    if (!force && runtime.state.inFlightSavePromise !== null) {
        return;
    }
    const targetPanes =
        reloadOptions.paneId === "left" || reloadOptions.paneId === "right"
            ? [runtime.getPane(reloadOptions.paneId)]
            : runtime.getVisiblePanes();
    for (const pane of targetPanes) {
        await reloadSinglePaneEntityFromDisk(runtime, controllers, pane, force);
    }
}

/**
 * Reloads active non-`.nom` vault files from disk across target or visible panes, preserving unsaved raw-text edits.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ force?: boolean, paneId?: ViewportPaneId }} [reloadOptions] Reload behavior flags.
 * @returns {Promise<void>}
 */
export async function reloadActiveVaultFileFromDisk(runtime, controllers, reloadOptions = {}) {
    const force = Boolean(reloadOptions.force);
    const targetPanes =
        reloadOptions.paneId === "left" || reloadOptions.paneId === "right"
            ? [runtime.getPane(reloadOptions.paneId)]
            : runtime.getVisiblePanes();
    for (const pane of targetPanes) {
        if (pane.activeVaultFile === null) {
            continue;
        }
        if (
            pane.activeVaultFile.kind === "raw_text" &&
            pane.rawTextEditor?.isDirty() &&
            !force
        ) {
            showExternalChangeBanner(
                runtime,
                pane.paneId,
                EXTERNAL_CHANGE_CONFLICT_MESSAGE,
                {
                    deleted: false,
                    entityId: null,
                    relativePath: pane.activeVaultFile.relativePath,
                }
            );
            continue;
        }
        hideExternalChangeBanner(runtime, pane.paneId);
        await controllers.navigation.loadVaultFileIntoActiveTab(
            pane.activeVaultFile.relativePath,
            pane.paneId
        );
    }
}

/**
 * Coalesces reactive refresh requests over a short debounce window before querying the backend.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ refreshActiveEntity?: boolean, refreshActiveFile?: boolean, refreshActiveLinks?: boolean }} [syncOptions] Coalesced refresh flags.
 */
export function scheduleReactiveSync(runtime, controllers, syncOptions = {}) {
    const { state } = runtime;
    state.pendingActiveEntityRefresh =
        state.pendingActiveEntityRefresh || Boolean(syncOptions.refreshActiveEntity);
    state.pendingActiveFileRefresh =
        state.pendingActiveFileRefresh || Boolean(syncOptions.refreshActiveFile);
    state.pendingActiveLinksRefresh =
        state.pendingActiveLinksRefresh || Boolean(syncOptions.refreshActiveLinks);
    if (state.reactiveRefreshTimerId !== null) {
        clearTimeout(state.reactiveRefreshTimerId);
    }
    state.reactiveRefreshTimerId = setTimeout(() => {
        state.reactiveRefreshTimerId = null;
        const shouldRefreshEntity = state.pendingActiveEntityRefresh;
        const shouldRefreshFile = state.pendingActiveFileRefresh;
        const shouldRefreshLinks = state.pendingActiveLinksRefresh;
        state.pendingActiveEntityRefresh = false;
        state.pendingActiveFileRefresh = false;
        state.pendingActiveLinksRefresh = false;
        void executeReactiveRefresh(
            runtime,
            controllers,
            shouldRefreshEntity,
            shouldRefreshFile,
            shouldRefreshLinks
        );
    }, REACTIVE_REFRESH_DEBOUNCE_MS);
}

/**
 * Displays the external-change conflict banner in `paneId` and records its message and metadata.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} paneId Target viewport pane ID.
 * @param {string} message Banner explanation text.
 * @param {AppBaseExternalConflict} conflictInfo Metadata describing the conflicted resource.
 */
export function showExternalChangeBanner(runtime, paneId, message, conflictInfo) {
    const pane = runtime.getPane(paneId);
    pane.externalChangeConflict = {
        ...conflictInfo,
        message,
    };
    const viewport = pane.viewport;
    if (!viewport?.externalChangeBanner) {
        return;
    }
    viewport.externalChangeMessage.textContent = message;
    viewport.externalChangeReloadButton.hidden = Boolean(conflictInfo?.deleted);
    viewport.externalChangeBanner.hidden = false;
}

/**
 * Updates active entity path and displayed filename-stem title on `pane` immediately upon a move event.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {string} newRelativePath Updated vault-relative path.
 */
export function syncMovedActiveEntityTitle(controllers, pane, newRelativePath) {
    const nextTitle = extractTitleFromRelativePath(newRelativePath);
    pane.activeDetail = {
        ...pane.activeDetail,
        relativePath: newRelativePath,
        title: nextTitle,
    };
    if (pane.viewport) {
        pane.viewport.docPathButton.textContent = newRelativePath;
        pane.viewport.movePathInput.value = newRelativePath;
    }
    if (!pane.rawMode && pane.inlineTarget === null) {
        controllers.renderer.renderActiveWorkspace(pane.paneId);
        return;
    }
    if (!pane.rawMode && pane.inlineTarget?.kind !== "title") {
        const titleHeading = pane.viewport?.displayTitleSlot?.querySelector?.("h1");
        if (titleHeading) {
            titleHeading.textContent = nextTitle;
        }
    }
}

/**
 * Runs one debounced reactive catalog, entity, link, and vault-file refresh cycle across visible panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {boolean} shouldRefreshEntity Whether active `.nom` entities should reload.
 * @param {boolean} shouldRefreshFile Whether active non-`.nom` vault files should reload.
 * @param {boolean} shouldRefreshLinks Whether active backlinks/outgoing links should refresh.
 * @returns {Promise<void>}
 */
async function executeReactiveRefresh(
    runtime,
    controllers,
    shouldRefreshEntity,
    shouldRefreshFile,
    shouldRefreshLinks
) {
    const capturedGeneration = runtime.state.vaultGeneration;
    try {
        await controllers.save.refreshCatalogAndStats();
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (shouldRefreshEntity) {
            await reloadActiveEntityFromDisk(runtime, controllers, { force: false });
        } else if (shouldRefreshLinks) {
            await refreshActiveEntityLinks(runtime, controllers);
        }
        if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (shouldRefreshFile) {
            await reloadActiveVaultFileFromDisk(runtime, controllers, { force: false });
        }
    } catch {
        // Preserve workspace state when background reactive refresh encounters transient failure.
    }
}

/**
 * Reloads one pane's active `.nom` entity from disk or displays its conflict banner when dirty.
 * Re-checks dirty status after `transport.getEntity` resolves so drafts typed during IPC are never lost.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {boolean} force Whether to overwrite dirty local buffers.
 * @returns {Promise<void>}
 */
async function reloadSinglePaneEntityFromDisk(runtime, controllers, pane, force) {
    const { autocomplete, state, transport } = runtime;
    if (pane.activeInvalidNom !== null) {
        const invalidPath = pane.activeInvalidNom.relativePath;
        const isDirty = pane.editMode && controllers.save.isRawDirty(pane.paneId);
        if (isDirty && !force) {
            showExternalChangeBanner(runtime, pane.paneId, EXTERNAL_CHANGE_CONFLICT_MESSAGE, {
                deleted: false,
                entityId: null,
                relativePath: invalidPath,
            });
            return;
        }
        hideExternalChangeBanner(runtime, pane.paneId);
        await controllers.navigation.loadVaultFileIntoActiveTab(invalidPath, pane.paneId);
        return;
    }
    if (pane.activeDetail === null) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const activeId = pane.activeDetail.file.entity.id;
    const activeRelativePath = pane.activeDetail.relativePath;
    if (!force && controllers.save.isPaneNomDirty(pane.paneId)) {
        showExternalChangeBanner(runtime, pane.paneId, EXTERNAL_CHANGE_CONFLICT_MESSAGE, {
            deleted: false,
            entityId: activeId,
            relativePath: activeRelativePath,
        });
        return;
    }
    try {
        const refreshed = await transport.getEntity(activeId);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeDetail?.file.entity.id !== activeId
        ) {
            return;
        }
        if (!force && controllers.save.isPaneNomDirty(pane.paneId)) {
            showExternalChangeBanner(runtime, pane.paneId, EXTERNAL_CHANGE_CONFLICT_MESSAGE, {
                deleted: false,
                entityId: activeId,
                relativePath: activeRelativePath,
            });
            return;
        }
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        autocomplete.close();
        pane.activeDetail = refreshed;
        recordEntityRevision(state, refreshed);
        pane.activeInvalidNom = null;
        pane.activeNomDiagnostic = null;
        pane.activeLayer2Validation = refreshed.validation ?? null;
        pane.activeRulesetErrors = refreshed.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(refreshed.file);
        pane.draftTitle = null;
        state.stats = refreshed.stats;
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        hideExternalChangeBanner(runtime, pane.paneId);
        controllers.save.refreshStatsBar();
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
    } catch (error) {
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeDetail?.file.entity.id !== activeId
        ) {
            return;
        }
        if (typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(activeRelativePath);
                if (
                    runtime.disposed ||
                    state.vaultGeneration !== capturedGeneration ||
                    pane.activeDetail?.file.entity.id !== activeId
                ) {
                    return;
                }
                if (!force && controllers.save.isPaneNomDirty(pane.paneId)) {
                    showExternalChangeBanner(
                        runtime,
                        pane.paneId,
                        EXTERNAL_CHANGE_CONFLICT_MESSAGE,
                        {
                            deleted: false,
                            entityId: activeId,
                            relativePath: activeRelativePath,
                        }
                    );
                    return;
                }
                if (opened.kind === "invalid_nom") {
                    hideExternalChangeBanner(runtime, pane.paneId);
                    await controllers.navigation.loadVaultFileIntoActiveTab(
                        activeRelativePath,
                        pane.paneId
                    );
                    return;
                }
            } catch {
                // Fall through to report the reload failure.
            }
        }
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}
