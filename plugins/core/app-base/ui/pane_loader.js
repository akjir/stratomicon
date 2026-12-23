// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-pane asynchronous `.nom` entity and vault-file loading with monotonic `loadSequence`
 * cancellation guards and scroll restoration for `app-base`.
 */

import { cloneNomFile } from "./editor_model.js";
import { recordEntityRevision } from "./save_queue.js";
import { formatErrorMessage, uncollapseAncestorFolders } from "./workspace_helpers.js";
import {
    getActiveTab,
    openEntityInWorkspace,
    openVaultFileInWorkspace,
} from "./workspace_model.js";
import { syncPaneHeaderSplitButtons } from "./workspace_pane_state.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").WorkspaceTab} WorkspaceTab
 */

/**
 * Applies `activeTab.scrollTop` (or resets scroll to `0`) on `pane`'s scroll container when no
 * deep-linked block scroll overrides it.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {WorkspaceTab | null} activeTab Active tab state in `pane`.
 */
export function applyActiveTabScrollTop(pane, activeTab) {
    const scrollElement = pane.viewport?.workspaceScroll;
    if (!scrollElement || activeTab?.highlightedBlockId) {
        return;
    }
    const targetScrollTop =
        activeTab !== null && Number.isFinite(activeTab.scrollTop) && activeTab.scrollTop > 0
            ? Math.round(activeTab.scrollTop)
            : 0;
    scrollElement.scrollTop = targetScrollTop;
}

/**
 * Snapshots the live scroll offset of `paneId`'s active tab before switching tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {ViewportPaneId} paneId Source pane ID.
 */
export function capturePaneScrollTop(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const activeTab = getActiveTab(runtime.state.workspace, paneId);
    const scrollTop = pane.viewport?.workspaceScroll?.scrollTop;
    if (activeTab !== null && Number.isFinite(scrollTop)) {
        activeTab.scrollTop = Math.max(0, Math.round(scrollTop));
    }
}

/**
 * Resets entity-specific editor state when switching onto an empty workspace tab in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
export function clearEmptyTabWorkspaceState(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId);
    pane.loadSequence += 1;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    runtime.autocomplete.close();
    pane.activeDetail = null;
    pane.activeInvalidNom = null;
    pane.activeLayer2Validation = null;
    pane.activeNomDiagnostic = null;
    pane.activeRulesetErrors = [];
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.highlightedBlockId = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.lastSavedRawSource = "";
    pane.editMode = false;
    pane.rawMode = false;
    controllers.reactive.hideExternalChangeBanner(pane.paneId);
    if (pane.viewport) {
        pane.viewport.deleteConfirmGroup.hidden = true;
        pane.viewport.deleteDocButton.hidden = false;
        pane.viewport.moveFileForm.hidden = true;
    }
    controllers.renderer.renderActiveWorkspace(pane.paneId);
}

/**
 * Opens an invalid `.nom` file directly inside forced Raw mode in `paneId` with its error highlighted.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {OpenedInvalidNomFile} opened Invalid `.nom` payload returned by `openVaultFile`.
 */
export function displayOpenedInvalidNom(runtime, controllers, paneId, opened) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    pane.loadSequence += 1;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    autocomplete.close();
    pane.activeDetail = null;
    pane.activeLayer2Validation = null;
    pane.activeRulesetErrors = [];
    pane.activeVaultFile = null;
    pane.rawTextEditor = null;
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.activeInvalidNom = opened;
    pane.activeNomDiagnostic = opened.diagnostic;
    const activeTab = getActiveTab(state.workspace, pane.paneId);
    pane.editMode = Boolean(activeTab?.editMode);
    pane.rawMode = true;
    controllers.reactive.hideExternalChangeBanner(pane.paneId);
    if (pane.viewport) {
        pane.viewport.deleteConfirmGroup.hidden = true;
        pane.viewport.deleteDocButton.hidden = false;
        pane.viewport.moveFileForm.hidden = true;
    }
    uncollapseAncestorFolders(state.collapsedFolders, opened.relativePath);
    controllers.renderer.renderActiveWorkspace(pane.paneId, {
        scrollToError: true,
        syncRawText: true,
    });
    controllers.save.setNotice(
        `Opened invalid .nom file in Raw mode: ${opened.diagnostic.message}`,
        "error"
    );
}

/**
 * Activates a non-`.nom` vault file view in `paneId` and clears any `.nom` entity draft state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} paneId Target pane ID.
 * @param {OpenedVaultFile} opened Vault file descriptor.
 */
export function displayOpenedVaultFile(runtime, controllers, paneId, opened) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, state } = runtime;
    pane.loadSequence += 1;
    controllers.save.clearAutoSaveTimer(pane.paneId);
    controllers.save.clearRawValidationTimer(pane.paneId);
    controllers.renderer.disposeActiveDisplayView(pane.paneId);
    autocomplete.close();
    pane.activeDetail = null;
    pane.activeInvalidNom = null;
    pane.activeLayer2Validation = null;
    pane.activeNomDiagnostic = null;
    pane.activeRulesetErrors = [];
    pane.draftFile = null;
    pane.draftTitle = null;
    pane.inlineTarget = null;
    pane.inlineOriginFile = null;
    pane.inlineAutoSaved = false;
    pane.highlightedBlockId = null;
    pane.activeVaultFile = opened;
    uncollapseAncestorFolders(state.collapsedFolders, opened.relativePath);
    controllers.renderer.renderActiveVaultFilePane(pane.paneId);
    applyActiveTabScrollTop(pane, getActiveTab(state.workspace, pane.paneId));
}

/**
 * Loads the active tab's `.nom` document or vault file for `paneId` from the backend with
 * monotonic `pane.loadSequence` cancellation so slower stale loads never overwrite newer tabs.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @param {boolean} [announceBlock] Whether to post a status notice when scrolling to a deep-linked block.
 * @param {{ fromRestore?: boolean }} [loadOptions] Optional restore-mode flags.
 * @returns {Promise<void>}
 */
export async function loadActiveTabFromBackend(
    runtime,
    controllers,
    paneId,
    announceBlock = false,
    loadOptions = {}
) {
    const pane = runtime.getPane(paneId);
    const { autocomplete, shell, state, transport } = runtime;
    const activeTab = getActiveTab(state.workspace, pane.paneId);
    if (activeTab !== null && activeTab.vaultFilePath) {
        await loadVaultFileIntoActiveTab(
            runtime,
            controllers,
            activeTab.vaultFilePath,
            pane.paneId,
            loadOptions
        );
        return;
    }
    controllers.renderer.disposeActivePluginHost(pane.paneId);
    pane.activeVaultFile = null;
    pane.rawTextEditor = null;

    if (activeTab === null || activeTab.entityId === null) {
        clearEmptyTabWorkspaceState(runtime, controllers, pane.paneId);
        applyActiveTabScrollTop(pane, activeTab);
        return;
    }

    pane.loadSequence += 1;
    const requestSequence = pane.loadSequence;
    const capturedGeneration = state.vaultGeneration;
    const requestedEntityId = activeTab.entityId;

    try {
        const detail = await transport.getEntity(requestedEntityId);
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            return;
        }
        controllers.save.clearAutoSaveTimer(pane.paneId);
        controllers.save.clearRawValidationTimer(pane.paneId);
        autocomplete.close();
        pane.activeDetail = detail;
        recordEntityRevision(state, detail);
        pane.activeInvalidNom = null;
        pane.activeNomDiagnostic = null;
        pane.activeLayer2Validation = detail.validation ?? null;
        pane.activeRulesetErrors = detail.rulesetErrors ?? [];
        pane.draftFile = cloneNomFile(detail.file);
        pane.highlightedBlockId = activeTab.highlightedBlockId;
        pane.editMode = Boolean(activeTab.editMode);
        pane.rawMode = Boolean(activeTab.rawMode);
        pane.inlineTarget = null;
        pane.inlineOriginFile = null;
        pane.inlineAutoSaved = false;
        controllers.reactive.hideExternalChangeBanner(pane.paneId);
        if (pane.viewport) {
            pane.viewport.deleteConfirmGroup.hidden = true;
            pane.viewport.deleteDocButton.hidden = false;
            pane.viewport.moveFileForm.hidden = true;
        }
        uncollapseAncestorFolders(state.collapsedFolders, detail.relativePath);
        controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
        if (shell.getActivePanelViewId("left") === "search") {
            await controllers.explorer.applySearchAndFilter();
            if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
                return;
            }
        }
        if (activeTab.highlightedBlockId !== null) {
            controllers.explorer.scrollToBlock(activeTab.highlightedBlockId, pane.paneId);
            if (announceBlock) {
                controllers.save.setNotice(
                    `Opened ${detail.file.entity.id}:${activeTab.highlightedBlockId}.`,
                    "info"
                );
            }
        } else {
            applyActiveTabScrollTop(pane, activeTab);
        }
    } catch (error) {
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            return;
        }
        const fallbackPath =
            state.entityLookup.get(requestedEntityId)?.relativePath ??
            (pane.activeDetail?.file.entity.id === requestedEntityId
                ? pane.activeDetail.relativePath
                : null);
        if (fallbackPath !== null && typeof transport.openVaultFile === "function") {
            try {
                const opened = await transport.openVaultFile(fallbackPath);
                if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
                    return;
                }
                if (opened.kind === "invalid_nom") {
                    activeTab.entityId = null;
                    activeTab.vaultFilePath = opened.relativePath;
                    activeTab.rawMode = true;
                    displayOpenedInvalidNom(runtime, controllers, pane.paneId, opened);
                    return;
                }
            } catch {
                // Fall through to report the original load failure.
            }
        }
        if (isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Resolves and renders a non-`.nom` vault file inside `paneId`'s active tab, guarding against
 * superseded loads via monotonic `pane.loadSequence` and `state.vaultGeneration`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 * @param {{ fromRestore?: boolean }} [loadOptions] Optional restore-mode flags preventing automatic OS launches.
 * @returns {Promise<void>}
 */
export async function loadVaultFileIntoActiveTab(
    runtime,
    controllers,
    relativePath,
    paneId,
    loadOptions = {}
) {
    const pane = runtime.getPane(paneId);
    if (typeof runtime.transport.openVaultFile !== "function") {
        return;
    }
    pane.loadSequence += 1;
    const requestSequence = pane.loadSequence;
    const capturedGeneration = runtime.state.vaultGeneration;

    try {
        const opened = await runtime.transport.openVaultFile(relativePath);
        if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            return;
        }
        if (opened.kind === "nom_entity") {
            await openEntityById(runtime, controllers, opened.detail.file.entity.id, null, {
                paneId: pane.paneId,
            });
            return;
        }
        if (opened.kind === "invalid_nom") {
            displayOpenedInvalidNom(runtime, controllers, pane.paneId, opened);
            return;
        }
        if (opened.kind === "external_open") {
            if (loadOptions?.fromRestore) {
                displayOpenedVaultFile(
                    runtime,
                    controllers,
                    pane.paneId,
                    buildExternalFallbackFile(opened)
                );
                return;
            }
            const outcome = await launchExternalVaultFile(runtime, opened);
            if (!isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
                return;
            }
            displayOpenedVaultFile(
                runtime,
                controllers,
                pane.paneId,
                buildExternalFallbackFile(opened)
            );
            if (outcome.ok) {
                controllers.save.setNotice(
                    `Opened ${opened.fileName || opened.relativePath} externally.`,
                    "info"
                );
            } else {
                controllers.save.setNotice(formatErrorMessage(outcome.error), "error");
            }
            return;
        }
        displayOpenedVaultFile(runtime, controllers, pane.paneId, opened);
    } catch (error) {
        if (isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence)) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Opens a `.nom` entity by ID in the target pane's current or new tab, opening a split when targeting `"right"`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} entityId Stable entity ID.
 * @param {string | null} blockId Optional block ID to highlight and scroll into view.
 * @param {{ announceBlock?: boolean, inNewTab?: boolean, paneId?: ViewportPaneId }} [openOptions] Tab opening options.
 * @returns {Promise<void>}
 */
export async function openEntityById(runtime, controllers, entityId, blockId, openOptions = {}) {
    const { shell, state } = runtime;
    const inNewTab = Boolean(openOptions.inNewTab);
    const targetPaneId =
        openOptions.paneId === "left" || openOptions.paneId === "right"
            ? openOptions.paneId
            : state.workspace.focusedPaneId;
    const willOpenRightSplit = targetPaneId === "right" && !state.workspace.split;

    if (!willOpenRightSplit) {
        const targetPane = runtime.getPane(targetPaneId);
        const isSwitchingEntity =
            inNewTab ||
            targetPane.activeInvalidNom !== null ||
            targetPane.activeVaultFile !== null ||
            (targetPane.activeDetail !== null &&
                targetPane.activeDetail.file.entity.id !== entityId);
        if (isSwitchingEntity && !(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
            return;
        }
    }

    shell.activateViewport("nom-workspace");
    const result = openEntityInWorkspace(state.workspace, entityId, {
        blockId,
        inNewTab,
        paneId: targetPaneId,
    });
    if (!result.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    if (result.splitChanged) {
        shell.setViewportSplit(true, { focusPane: result.paneId });
    } else if (state.workspace.split) {
        shell.setFocusedViewportPane(result.paneId);
    }
    syncPaneHeaderSplitButtons(runtime);
    await loadActiveTabFromBackend(
        runtime,
        controllers,
        result.paneId,
        openOptions.announceBlock ?? blockId !== null
    );
    runtime.markSessionStateDirty();
}

/**
 * Routes a clicked vault file through native `.nom`, external OS launch, or workspace file panes.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {{ inNewTab?: boolean, paneId?: ViewportPaneId }} [openOptions] Tab opening options.
 * @returns {Promise<void>}
 */
export async function openVaultFileByPath(runtime, controllers, relativePath, openOptions = {}) {
    const { shell, state, transport } = runtime;
    if (typeof transport.openVaultFile !== "function") {
        return;
    }
    const targetPaneId =
        openOptions.paneId === "left" || openOptions.paneId === "right"
            ? openOptions.paneId
            : state.workspace.focusedPaneId;
    const willOpenRightSplit = targetPaneId === "right" && !state.workspace.split;
    const capturedGeneration = state.vaultGeneration;

    try {
        const opened = await transport.openVaultFile(relativePath);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (opened.kind === "nom_entity") {
            await openEntityById(
                runtime,
                controllers,
                opened.detail.file.entity.id,
                null,
                openOptions
            );
            return;
        }
        if (opened.kind === "external_open") {
            const outcome = await launchExternalVaultFile(runtime, opened);
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            if (outcome.ok) {
                controllers.save.setNotice(
                    `Opened ${opened.fileName || opened.relativePath} externally.`,
                    "info"
                );
                return;
            }
            await openExternalFallbackTab(
                runtime,
                controllers,
                relativePath,
                opened,
                outcome.error,
                openOptions
            );
            return;
        }
        if (
            !willOpenRightSplit &&
            !(await controllers.save.ensureActiveChangesSaved(targetPaneId))
        ) {
            return;
        }
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        shell.activateViewport("nom-workspace");
        const result = openVaultFileInWorkspace(state.workspace, relativePath, {
            inNewTab: Boolean(openOptions.inNewTab),
            paneId: targetPaneId,
        });
        if (!result.opened) {
            controllers.save.setNotice("Maximum number of open tabs reached.", "error");
            return;
        }
        if (result.splitChanged) {
            shell.setViewportSplit(true, { focusPane: result.paneId });
        } else if (state.workspace.split) {
            shell.setFocusedViewportPane(result.paneId);
        }
        syncPaneHeaderSplitButtons(runtime);
        if (opened.kind === "invalid_nom") {
            displayOpenedInvalidNom(runtime, controllers, result.paneId, opened);
        } else {
            displayOpenedVaultFile(runtime, controllers, result.paneId, opened);
        }
        runtime.markSessionStateDirty();
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Converts an `external_open` vault file descriptor into an inspectable binary fallback record.
 * @param {OpenedExternalOpenFile} opened Vault file descriptor returned by `openVaultFile`.
 * @returns {OpenedBinaryUnsupportedFile & { alwaysOpenExternally: boolean }}
 */
function buildExternalFallbackFile(opened) {
    return {
        alwaysOpenExternally: true,
        detectedType: opened.detectedType || "Binary data",
        extension: opened.extension ?? null,
        fileName: opened.fileName || opened.relativePath,
        folderPath: opened.folderPath ?? "",
        isKnownExtension: Boolean(opened.extension),
        kind: "binary_unsupported",
        relativePath: opened.relativePath,
        sizeBytes: opened.sizeBytes,
        syncRules: opened.syncRules ?? null,
    };
}

/**
 * Returns true when an asynchronous pane load still matches the live runtime, vault generation, and pane sequence.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target viewport pane runtime.
 * @param {number} capturedGeneration Vault generation captured when the load began.
 * @param {number} requestSequence Monotonic pane load sequence captured when the load began.
 * @returns {boolean}
 */
function isPaneLoadCurrent(runtime, pane, capturedGeneration, requestSequence) {
    return (
        !runtime.disposed &&
        runtime.state.vaultGeneration === capturedGeneration &&
        pane.loadSequence === requestSequence
    );
}

/**
 * Invokes OS external handoff for a vault file and returns a structured result without throwing.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {OpenedVaultFile} opened Vault file descriptor.
 * @returns {Promise<{ error: unknown, ok: boolean }>}
 */
async function launchExternalVaultFile(runtime, opened) {
    if (typeof runtime.transport.openFileExternally !== "function") {
        return {
            error: new Error("Opening files externally is unavailable in this environment."),
            ok: false,
        };
    }
    try {
        await runtime.transport.openFileExternally(opened.relativePath);
        return { error: null, ok: true };
    } catch (error) {
        return { error, ok: false };
    }
}

/**
 * Opens a fallback binary file tab when external OS launch fails for an `external_open` file.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} relativePath Vault-relative file path.
 * @param {OpenedExternalOpenFile} opened Original `openVaultFile` response.
 * @param {unknown} error External launch failure.
 * @param {{ inNewTab?: boolean, paneId?: ViewportPaneId }} openOptions Tab opening options.
 * @returns {Promise<void>}
 */
async function openExternalFallbackTab(
    runtime,
    controllers,
    relativePath,
    opened,
    error,
    openOptions
) {
    const { shell, state } = runtime;
    const targetPaneId =
        openOptions.paneId === "left" || openOptions.paneId === "right"
            ? openOptions.paneId
            : state.workspace.focusedPaneId;
    const willOpenRightSplit = targetPaneId === "right" && !state.workspace.split;
    if (!willOpenRightSplit && !(await controllers.save.ensureActiveChangesSaved(targetPaneId))) {
        return;
    }
    shell.activateViewport("nom-workspace");
    const fallbackTab = openVaultFileInWorkspace(state.workspace, relativePath, {
        inNewTab: Boolean(openOptions.inNewTab),
        paneId: targetPaneId,
    });
    if (!fallbackTab.opened) {
        controllers.save.setNotice("Maximum number of open tabs reached.", "error");
        return;
    }
    if (fallbackTab.splitChanged) {
        shell.setViewportSplit(true, { focusPane: fallbackTab.paneId });
    } else if (state.workspace.split) {
        shell.setFocusedViewportPane(fallbackTab.paneId);
    }
    syncPaneHeaderSplitButtons(runtime);
    displayOpenedVaultFile(
        runtime,
        controllers,
        fallbackTab.paneId,
        buildExternalFallbackFile(opened)
    );
    controllers.save.setNotice(formatErrorMessage(error), "error");
    runtime.markSessionStateDirty();
}
