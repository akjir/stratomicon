// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Schema, catalog, and editor-config refreshes plus split-pane sibling synchronization after saves.
 */

import { cloneNomFile } from "./editor_model.js";
import { normalizeEditorConfig } from "./raw_editor_editing.js";
import { isPaneNomDirty } from "./save_queue.js";
import { getActiveTab } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Applies normalized `section "editor"` options from `config.nom` and refreshes Raw editor visuals on all mounted panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {Record<string, unknown> | null | undefined} rawSection Raw `editor` config section.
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
 * Intended strictly for controlled full resynchronization (event gaps, SSE reconnect, index rebuild).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function refreshCatalogAndStats(runtime, controllers) {
    const { shell, state, transport } = runtime;
    const capturedGeneration = state.vaultGeneration;

    const entities = await transport.listEntities({});
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
        return;
    }

    let folders = state.vaultFolders;
    if (typeof transport.listFolders === "function") {
        folders = await transport.listFolders();
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
    }

    let vaultFiles = state.vaultFiles;
    if (typeof transport.listVaultFiles === "function") {
        vaultFiles = await transport.listVaultFiles();
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
    }

    state.allEntities = entities;
    state.vaultFolders = folders;
    state.vaultFiles = vaultFiles;
    controllers.explorer.rebuildLookupAndSelectors();
    if (shell.getActivePanelViewId("left") === "search") {
        await controllers.explorer.applySearchAndFilter();
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
    }
    controllers.navigation.pushTabsToShell();
}

/**
 * Coalesces concurrent full catalog resync requests so at most one full reload runs at a time
 * and bursts collapse into a single trailing resync pass.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export function runCoalescedCatalogResync(runtime, controllers) {
    const { state } = runtime;
    if (state.catalogResyncInFlight !== null && state.catalogResyncInFlight !== undefined) {
        state.catalogResyncQueued = true;
        return state.catalogResyncInFlight;
    }
    const runLoop = async () => {
        do {
            state.catalogResyncQueued = false;
            const capturedGeneration = state.vaultGeneration;
            await refreshCatalogAndStats(runtime, controllers);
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
 * Loads `section "editor"` from `config.nom` via plugin config API and applies it.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function refreshEditorConfig(runtime, controllers) {
    const capturedGeneration = runtime.state.vaultGeneration;
    let section = null;
    let hasSource = false;
    try {
        if (typeof runtime.configApi?.get === "function") {
            hasSource = true;
            const fetched = await runtime.configApi.get({ kind: "module", name: "editor" });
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
 * Updates the sibling split pane when both panes show the same `.nom` entity saved in `sourcePane`.
 * Clean sibling panes refresh immediately; dirty sibling panes surface an external-change banner.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Pane that persisted the save.
 * @param {EntityDetail} savedDetail Saved canonical entity detail.
 */
export function syncSiblingPaneAfterEntitySave(runtime, controllers, sourcePane, savedDetail) {
    if (!runtime.state.workspace.split) {
        return;
    }
    const siblingPaneId = sourcePane.paneId === "left" ? "right" : "left";
    const siblingPane = runtime.getPane(siblingPaneId);
    // When both panes subscribe to the same shared DocumentInstance, DocumentStore already synchronized them.
    if (sourcePane.document !== null && siblingPane.document === sourcePane.document) {
        return;
    }
    const sameEntity =
        siblingPane.activeDetail?.file.entity.id === savedDetail.file.entity.id ||
        siblingPane.activeDetail?.relativePath === savedDetail.relativePath ||
        siblingPane.activeInvalidNom?.relativePath === savedDetail.relativePath;
    if (!sameEntity) {
        return;
    }
    if (isPaneNomDirty(runtime, siblingPane)) {
        controllers.reactive.showExternalChangeBanner(
            siblingPaneId,
            "This file was updated in the other pane. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: savedDetail.file.entity.id,
                relativePath: savedDetail.relativePath,
            }
        );
        return;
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
    const siblingTab = getActiveTab(runtime.state.workspace, siblingPaneId);
    if (siblingTab !== null && siblingTab.vaultFilePath === savedDetail.relativePath) {
        siblingTab.entityId = savedDetail.file.entity.id;
        siblingTab.vaultFilePath = null;
    }
    controllers.reactive.hideExternalChangeBanner(siblingPaneId);
    controllers.renderer.renderActiveWorkspace(siblingPaneId, { syncRawText: true });
}

/**
 * Updates the sibling split pane when `sourcePane` saved an invalid `.nom` file also open in the sibling.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Pane that persisted the invalid `.nom` save.
 * @param {OpenedInvalidNomFile} invalidPayload Saved invalid `.nom` descriptor.
 */
export function syncSiblingPaneAfterInvalidNomSave(runtime, controllers, sourcePane, invalidPayload) {
    if (!runtime.state.workspace.split) {
        return;
    }
    const siblingPaneId = sourcePane.paneId === "left" ? "right" : "left";
    const siblingPane = runtime.getPane(siblingPaneId);
    if (sourcePane.document !== null && siblingPane.document === sourcePane.document) {
        return;
    }
    const sameFile =
        siblingPane.activeDetail?.relativePath === invalidPayload.relativePath ||
        siblingPane.activeInvalidNom?.relativePath === invalidPayload.relativePath;
    if (!sameFile) {
        return;
    }
    if (isPaneNomDirty(runtime, siblingPane)) {
        controllers.reactive.showExternalChangeBanner(
            siblingPaneId,
            "This file was updated in the other pane. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: null,
                relativePath: invalidPayload.relativePath,
            }
        );
        return;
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
    const siblingTab = getActiveTab(runtime.state.workspace, siblingPaneId);
    if (siblingTab !== null) {
        siblingTab.entityId = null;
        siblingTab.vaultFilePath = invalidPayload.relativePath;
        siblingTab.highlightedBlockId = null;
    }
    controllers.reactive.hideExternalChangeBanner(siblingPaneId);
    controllers.renderer.renderActiveWorkspace(siblingPaneId, { syncRawText: true });
}

/**
 * Updates the sibling split pane when both panes show the same raw text vault file saved in `sourcePane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} sourcePane Pane that persisted the save.
 * @param {{ content: string, relativePath: string, revision: string, sizeBytes: number }} saved Saved raw text file DTO.
 */
export function syncSiblingPaneAfterRawTextSave(runtime, controllers, sourcePane, saved) {
    if (!runtime.state.workspace.split) {
        return;
    }
    const siblingPaneId = sourcePane.paneId === "left" ? "right" : "left";
    const siblingPane = runtime.getPane(siblingPaneId);
    if (sourcePane.document !== null && siblingPane.document === sourcePane.document) {
        return;
    }
    if (
        siblingPane.activeVaultFile?.kind !== "raw_text" ||
        siblingPane.activeVaultFile.relativePath !== saved.relativePath
    ) {
        return;
    }
    if (siblingPane.rawTextEditor?.isDirty()) {
        controllers.reactive.showExternalChangeBanner(
            siblingPaneId,
            "This file was updated in the other pane. Unsaved local edits are preserved.",
            {
                deleted: false,
                entityId: null,
                relativePath: saved.relativePath,
            }
        );
        return;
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
