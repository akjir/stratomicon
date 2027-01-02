// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window Left-drawer vault file tree rendering, folder collapse controls, create/folder/move
 * drawers, and template/entity creation flows for `app-base`.
 */

import {
    applyEntityDetailCatalogDelta,
    applyEntityMovedCatalogDelta,
    commitCatalogDeltaUi,
    syncCatalogIndexes,
} from "./catalog_store.js";
import { syncCutDimmingForContainer } from "./clipboard_actions.js";
import { attachPaneToDocument } from "./document_pane_sync.js";
import { DOCUMENT_EVENTS, DOCUMENT_STATES } from "./document_state_machine.js";
import {
    cloneNomFile,
    extractTitleFromRelativePath,
    validateEntityFilenameTitle,
} from "./editor_model.js";
import {
    cancelInlineFileRename,
    cancelInlineFolderRename,
    commitInlineFileRename,
    commitInlineFolderRename,
    moveFileToFolder,
    moveFolderToFolder,
    startInlineFileRename,
    startInlineFolderRename,
} from "./file_actions.js";
import {
    extractTemplatePrompts,
    instantiateTemplateWithMeta,
    resolveTemplateDefaults,
    scaffoldEntityRequest,
} from "./nom_ast_helpers.js";
import {
    beginDocumentSave,
    isPaneMounted,
    recordEntityRevision,
    resolveEntityExpectedRevision,
    runSerializedSave,
    settleDocumentSaveError,
} from "./save_queue.js";
import { renderVaultFileTree } from "./views.js";
import {
    collapseFolderSubtree,
    expandAncestorFolders,
    expandFolderWithAncestors,
    focusAndPlaceCaret,
    formatErrorMessage,
    normalizeVaultRelativePath,
    parentFolderPath,
    populateEntityCreateSelect,
} from "./workspace_helpers.js";
import {
    allocateUntitledEntityPath,
    buildVaultFileTree,
    collectFolderPaths,
    hasAnyExpandedFolder,
    openEntityInWorkspace,
    pruneExpandedFoldersForTree,
    setActiveViewEditMode,
    setActiveViewRawMode,
} from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates an untitled empty `.nom` file inside `folderPath` and focuses its inline title editor in `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [folderPath] Relative folder prefix or empty string for vault root.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function createEmptyFileInFolder(runtime, controllers, folderPath = "", paneId) {
    const { state, transport } = runtime;
    const targetPane = runtime.getPane(paneId);
    if (targetPane === null || !(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))) {
        return;
    }
    const relativePath = allocateUntitledEntityPath(state.allEntities, folderPath);
    const title = extractTitleFromRelativePath(relativePath);
    const request = scaffoldEntityRequest(state.activeSchema, "document", title, relativePath);
    try {
        const created = await transport.createEntity(request);
        const filesElements = targetPane.drawers.files;
        if (filesElements) {
            filesElements.createDocDrawer.hidden = true;
            filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
            filesElements.createFolderDrawer.hidden = true;
            filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
        }
        await mountNewlyCreatedEntity(runtime, controllers, targetPane, created, {
            focusTitle: true,
        });
        controllers.save.setNotice(`Created empty file ${created.relativePath}.`, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Creates a new folder path in the vault, expands its ancestors, and rebuilds explorer trees.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} rawFolderPath User-entered folder name or relative path.
 * @param {string} [paneId] Originating window ID.
 * @returns {Promise<void>}
 */
export async function createFolderPath(runtime, controllers, rawFolderPath, paneId) {
    const { state, transport } = runtime;
    const trimmed = String(rawFolderPath ?? "").trim();
    if (trimmed.length === 0) {
        controllers.save.setNotice("Enter a folder name or relative path first.", "error");
        return;
    }
    try {
        state.vaultFolders = await transport.createFolder(trimmed);
        const originPane = runtime.getPane(paneId);
        const filesElements = originPane?.drawers.files ?? null;
        if (filesElements) {
            filesElements.createFolderInput.value = "";
            filesElements.createFolderDrawer.hidden = true;
            filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
        }
        expandAncestorFolders(state.expandedFolders, trimmed);
        rebuildLookupAndSelectors(runtime, controllers);
        controllers.save.setNotice(`Created folder ${trimmed}.`, "success");
    } catch (error) {
        controllers.save.setNotice(formatErrorMessage(error), "error");
    }
}

/**
 * Instantiates a new entity from `templateDetail` per `STRAT-DOC-008` in `app-base` and opens it in Edit mode.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail} templateDetail Loaded template entity detail.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function createFromTemplate(runtime, controllers, templateDetail, paneId) {
    const { shell, state, transport } = runtime;
    const targetPane = runtime.getPane(paneId);
    if (targetPane === null || !(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))) {
        return;
    }
    if (runtime.disposed) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const resolvedDefaults = resolveTemplateDefaults(templateDetail);
    const defaultRelativePath =
        resolvedDefaults.titlePattern.length > 0
            ? resolvedDefaults.defaultFolder.length > 0
                ? `${resolvedDefaults.defaultFolder}/${resolvedDefaults.titlePattern}.nom`
                : `${resolvedDefaults.titlePattern}.nom`
            : allocateUntitledEntityPath(state.allEntities, resolvedDefaults.defaultFolder);
    const defaultStem = extractTitleFromRelativePath(defaultRelativePath);
    const defaultPromptValue =
        resolvedDefaults.defaultFolder.length > 0
            ? `${resolvedDefaults.defaultFolder}/${defaultStem}`
            : defaultStem;
    let relativePath = defaultRelativePath;
    let title = defaultStem;
    if (typeof shell.showPrompt === "function") {
        const entered = await shell.showPrompt({
            confirmLabel: "Create",
            defaultValue: defaultPromptValue,
            label: "File name or relative path (optional folder prefix)",
            placeholder: defaultPromptValue,
            title: `Create from template "${templateDetail.title || templateDetail.file.entity.id}"`,
        });
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (entered === null || entered === undefined) {
            return;
        }
        const trimmed = String(entered).trim().replace(/^\/+|\/+$/g, "");
        if (trimmed.length > 0) {
            const normalizedPath = trimmed.toLowerCase().endsWith(".nom")
                ? trimmed
                : `${trimmed}.nom`;
            const candidateTitle = extractTitleFromRelativePath(normalizedPath);
            const titleCheck = validateEntityFilenameTitle(candidateTitle);
            if (!titleCheck.valid) {
                controllers.save.setNotice(titleCheck.message, "error");
                return;
            }
            relativePath = normalizedPath;
            title = titleCheck.trimmed;
        }
    }
    const { cursorBlockId, request } = instantiateTemplateWithMeta(
        templateDetail,
        state.activeSchema,
        title,
        relativePath
    );
    try {
        const created = await transport.createEntity(request);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        await mountNewlyCreatedEntity(runtime, controllers, targetPane, created, {
            cursorBlockId,
            focusTitle: cursorBlockId === null,
        });
        controllers.save.setNotice(
            `Created ${created.relativePath} from template ${templateDetail.title || templateDetail.file.entity.id}.`,
            "success"
        );
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Creates a minimal canonical `document` stub `.nom` entity for an unresolved forward link
 * without navigating away from the active view or disrupting an open inline edit session.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ relativePath: string, title: string }} target Validated target title and vault-relative path.
 * @returns {Promise<{ entityId: string, relativePath: string, title: string } | null>}
 */
export async function createStubEntityForLink(runtime, controllers, target) {
    const { state, transport } = runtime;
    const relativePath = typeof target?.relativePath === "string" ? target.relativePath.trim() : "";
    const title = typeof target?.title === "string" ? target.title.trim() : "";
    if (relativePath.length === 0 || title.length === 0 || runtime.disposed) {
        return null;
    }
    const capturedGeneration = state.vaultGeneration;
    const request = scaffoldEntityRequest(state.activeSchema, "document", title, relativePath);
    try {
        const created = await transport.createEntity(request);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return null;
        }
        recordEntityRevision(state, created);
        expandAncestorFolders(state.expandedFolders, created.relativePath);
        commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, created));
        const createdTitle = created.title || extractTitleFromRelativePath(created.relativePath);
        controllers.save.setNotice(
            `Created ${created.relativePath} (${created.file.entity.id}).`,
            "success"
        );
        return {
            entityId: created.file.entity.id,
            relativePath: created.relativePath,
            title: createdTitle,
        };
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
        return null;
    }
}

/**
 * Handles submission of `paneId`'s Left-drawer Create Entity / Template form.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {SubmitEvent} event Form submit event.
 * @param {string} [paneId] Target window ID.
 * @returns {Promise<void>}
 */
export async function handleCreateEntitySubmit(runtime, controllers, event, paneId) {
    const { state, transport } = runtime;
    event.preventDefault();
    const targetPane = runtime.getPane(paneId);
    const filesElements = targetPane?.drawers.files ?? null;
    if (
        targetPane === null ||
        filesElements === null ||
        !(await controllers.save.ensureActiveChangesSaved(targetPane.paneId))
    ) {
        return;
    }
    const resolved = resolveCreateEntityInputs(filesElements, controllers);
    if (resolved === null) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const titleAutoFilled = filesElements.createTitleInput.dataset.autoFilledByTemplate === "true";
    const pathAutoFilled = filesElements.createPathInput.dataset.autoFilledByTemplate === "true";
    try {
        /** @type {CreateEntityRequest} */
        let request;
        /** @type {string | null} */
        let cursorBlockId = null;
        if (resolved.selection.startsWith("template:")) {
            const templateId = resolved.selection.slice("template:".length);
            const templateDetail = await transport.getEntity(templateId);
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            if (
                extractTemplatePrompts(templateDetail).length > 0 &&
                typeof runtime.shell.showDialog === "function" &&
                typeof controllers.explorer.openNewFromTemplateDialog === "function"
            ) {
                const rawPath = filesElements.createPathInput.value.trim();
                const userFolderPrefix = pathAutoFilled
                    ? ""
                    : rawPath.endsWith("/")
                      ? rawPath.replace(/^\/+|\/+$/g, "")
                      : resolved.relativePath
                        ? parentFolderPath(resolved.relativePath)
                        : "";
                await controllers.explorer.openNewFromTemplateDialog({
                    folderPrefix: userFolderPrefix,
                    initialTemplateDetail: templateDetail,
                    initialTemplateId: templateDetail.file.entity.id,
                    initialTitle: titleAutoFilled ? "" : resolved.title,
                    lockedTemplate: true,
                    paneId: targetPane.paneId,
                });
                return;
            }
            let effectiveRelativePath = resolved.relativePath;
            if (effectiveRelativePath === null) {
                const defaults = resolveTemplateDefaults(templateDetail);
                if (defaults.defaultFolder.length > 0) {
                    effectiveRelativePath = `${defaults.defaultFolder}/${resolved.title}.nom`;
                }
            }
            const instantiated = instantiateTemplateWithMeta(
                templateDetail,
                state.activeSchema,
                resolved.title,
                effectiveRelativePath
            );
            request = instantiated.request;
            cursorBlockId = instantiated.cursorBlockId;
        } else {
            const directive = resolved.selection.startsWith("entity:")
                ? resolved.selection.slice("entity:".length)
                : "document";
            request = scaffoldEntityRequest(
                state.activeSchema,
                directive,
                resolved.title,
                resolved.relativePath
            );
        }
        const created = await transport.createEntity(request);
        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        filesElements.createTitleInput.value = "";
        delete filesElements.createTitleInput.dataset.autoFilledByTemplate;
        filesElements.createPathInput.value = "";
        delete filesElements.createPathInput.dataset.autoFilledByTemplate;
        filesElements.createDocDrawer.hidden = true;
        filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
        await mountNewlyCreatedEntity(runtime, controllers, targetPane, created, {
            cursorBlockId,
            focusTitle: false,
        });
        controllers.save.setNotice(`Created ${created.relativePath}.`, "success");
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Handles submission of `paneId`'s viewport Move / Rename path form while preserving the stable entity ID.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {SubmitEvent} event Form submit event.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function handleMoveEntitySubmit(runtime, controllers, event, paneId) {
    const pane = runtime.getPane(paneId);
    event.preventDefault();
    if (
        pane === null ||
        pane.activeDetail === null ||
        !pane.viewport ||
        !(await controllers.save.ensureActiveChangesSaved(pane.paneId))
    ) {
        return;
    }
    const targetRelativePath = pane.viewport.movePathInput.value.trim();
    await moveActiveEntityInPane(runtime, controllers, pane, targetRelativePath);
}

/**
 * Moves the active `.nom` entity inside `pane` to `targetRelativePath` through the serialized
 * OCC-guarded save queue, rekeying the shared `DocumentInstance`, updating explorer/bookmark state,
 * and preserving the entity's Base62 ID and incoming interlinks.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} targetRelativePath Destination vault-relative `.nom` path.
 * @param {{
 *   skipRender?: boolean,
 *   suppressErrorNotice?: boolean,
 *   suppressSuccessNotice?: boolean,
 * }} [options] Optional UI feedback overrides.
 * @returns {Promise<{ detail: EntityDetail | null, errorMessage: string | null, isConflict: boolean, moved: boolean }>}
 */
export async function moveActiveEntityInPane(
    runtime,
    controllers,
    pane,
    targetRelativePath,
    options = {}
) {
    const { state, transport } = runtime;
    if (pane === null || pane.activeDetail === null) {
        return { detail: null, errorMessage: null, isConflict: false, moved: false };
    }
    const capturedGeneration = state.vaultGeneration;
    const expectedEntityId = pane.activeDetail.file.entity.id;
    const oldRelativePath = pane.activeDetail.relativePath;
    /** @type {{ detail: EntityDetail | null, errorMessage: string | null, isConflict: boolean, moved: boolean }} */
    let outcome = { detail: null, errorMessage: null, isConflict: false, moved: false };

    await runSerializedSave(runtime, async () => {
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            pane.activeDetail?.file.entity.id !== expectedEntityId
        ) {
            return;
        }
        const doc =
            pane.document?.state.entityId === expectedEntityId
                ? pane.document
                : (runtime.documentStore?.findByEntityId(expectedEntityId) ?? null);
        const expectedRevision = resolveEntityExpectedRevision(runtime, pane, expectedEntityId);
        const attempt = beginDocumentSave(doc, {
            allowConflictResolve: false,
            expectedRevision,
            sourceViewId: pane.viewId,
            vaultGeneration: capturedGeneration,
        });
        if (!attempt.accepted) {
            return;
        }
        const activeSaveSeq = attempt.saveSeq;
        try {
            const moved = await transport.moveEntity(
                expectedEntityId,
                targetRelativePath,
                expectedRevision.length > 0 ? expectedRevision : null
            );
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            const paneOwnsTarget =
                isPaneMounted(runtime, pane) &&
                pane.activeDetail?.file.entity.id === expectedEntityId;
            recordEntityRevision(state, moved);
            if (doc !== null && activeSaveSeq > 0 && doc.status !== DOCUMENT_STATES.CLOSED) {
                runtime.documentStore?.rekey(doc, {
                    entityId: moved.file.entity.id,
                    kind: "nom_entity",
                    relativePath: moved.relativePath,
                });
                doc.transition({
                    detail: moved,
                    draftFile: cloneNomFile(moved.file),
                    entityId: moved.file.entity.id,
                    indexStatus: moved.indexStatus ?? moved.stats?.indexStatus ?? "current",
                    invalidNom: null,
                    kind: "nom_entity",
                    lastSavedRawSource: moved.rawNom,
                    layer2Validation: moved.validation ?? null,
                    nomDiagnostic: null,
                    relativePath: moved.relativePath,
                    revision: moved.revision,
                    rulesetErrors: moved.rulesetErrors ?? [],
                    saveSeq: activeSaveSeq,
                    sourceViewId: paneOwnsTarget ? pane.viewId : null,
                    type: DOCUMENT_EVENTS.SAVE_SUCCEEDED,
                    vaultFile: null,
                    vaultGeneration: capturedGeneration,
                });
            } else if (paneOwnsTarget) {
                pane.activeDetail = moved;
                pane.draftFile = cloneNomFile(moved.file);
            }
            if (paneOwnsTarget) {
                pane.draftTitle = null;
                pane.inlineTarget = null;
                pane.inlineOriginFile = null;
                pane.inlineAutoSaved = false;
                if (pane.viewport) {
                    pane.viewport.moveFileForm.hidden = true;
                }
            }
            expandAncestorFolders(state.expandedFolders, moved.relativePath);
            commitCatalogDeltaUi(
                runtime,
                controllers,
                applyEntityMovedCatalogDelta(state, {
                    detail: moved,
                    entityId: moved.file.entity.id,
                    newRelativePath: moved.relativePath,
                    oldRelativePath,
                    title: moved.title,
                })
            );
            controllers.bookmarksTags?.handleFileMoved?.(oldRelativePath, moved.relativePath);
            if (paneOwnsTarget && !options.skipRender) {
                controllers.renderer.renderActiveWorkspace(pane.paneId, { syncRawText: true });
            }
            controllers.save.syncSiblingPaneAfterEntitySave(pane, moved);
            if (!options.suppressSuccessNotice) {
                controllers.save.setNotice(
                    `Moved file to ${moved.relativePath}. Stable ID ${moved.file.entity.id} and all interlinks preserved.`,
                    "success"
                );
            }
            outcome = { detail: moved, errorMessage: null, isConflict: false, moved: true };
        } catch (error) {
            const settled = settleDocumentSaveError(runtime, controllers, {
                activeSaveSeq,
                capturedGeneration,
                doc,
                entityId: expectedEntityId,
                error,
                expectedRevision,
                pane,
                relativePath: oldRelativePath,
            });
            if (!settled.isConflict && settled.message.length > 0 && !options.suppressErrorNotice) {
                controllers.save.setNotice(settled.message, "error");
            }
            outcome = {
                detail: null,
                errorMessage: settled.message || formatErrorMessage(error),
                isConflict: Boolean(settled.isConflict),
                moved: false,
            };
        }
    });
    return outcome;
}

/**
 * Opens the Left drawer `Files` view and Create Entity form inside `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [preset] Optional preset (`"entity:<directive>"` or `"template:<id>"`).
 * @param {string} [folderPrefix] Optional relative folder prefix.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function openCreateDrawer(runtime, preset = "entity:document", folderPrefix = "", paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    pane.windowShell?.setDrawerOpen("left", true);
    pane.windowShell?.activateDrawerView("left", "files");
    const filesElements = pane.drawers.files;
    if (!filesElements) {
        return;
    }
    filesElements.createFolderDrawer.hidden = true;
    filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "false");
    filesElements.createDocDrawer.hidden = false;
    filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "true");
    if (preset) {
        filesElements.createTemplateSelect.value = preset;
    }
    if (filesElements.createTitleInput.dataset.autoFilledByTemplate === "true") {
        filesElements.createTitleInput.value = "";
    }
    delete filesElements.createTitleInput.dataset.autoFilledByTemplate;
    delete filesElements.createPathInput.dataset.autoFilledByTemplate;
    filesElements.createPathInput.value = folderPrefix ? `${folderPrefix}/` : "";
    syncCreateDrawerTemplateDefaults(runtime, pane.paneId);
    focusAndPlaceCaret(filesElements.createTitleInput);
}

/**
 * Applies a selected template's `default_folder` and `title_pattern` onto the sidebar Create drawer
 * inputs without overwriting user-entered values.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [paneId] Target window ID.
 */
export function syncCreateDrawerTemplateDefaults(runtime, paneId) {
    const pane = runtime.getPane(paneId);
    const filesElements = pane?.drawers.files ?? null;
    if (!filesElements) {
        return;
    }
    const selection = filesElements.createTemplateSelect.value || "entity:document";
    if (!selection.startsWith("template:")) {
        if (filesElements.createTitleInput.dataset.autoFilledByTemplate === "true") {
            filesElements.createTitleInput.value = "";
            delete filesElements.createTitleInput.dataset.autoFilledByTemplate;
        }
        if (filesElements.createPathInput.dataset.autoFilledByTemplate === "true") {
            filesElements.createPathInput.value = "";
            delete filesElements.createPathInput.dataset.autoFilledByTemplate;
        }
        return;
    }
    const templateId = selection.slice("template:".length);
    const summary = runtime.state.entityLookup.get(templateId) ?? null;
    if (summary === null) {
        return;
    }
    const defaults = resolveTemplateDefaults(summary);
    const canFillPath =
        filesElements.createPathInput.value.trim().length === 0 ||
        filesElements.createPathInput.dataset.autoFilledByTemplate === "true";
    if (canFillPath) {
        filesElements.createPathInput.value =
            defaults.defaultFolder.length > 0 ? `${defaults.defaultFolder}/` : "";
        if (defaults.defaultFolder.length > 0) {
            filesElements.createPathInput.dataset.autoFilledByTemplate = "true";
        } else {
            delete filesElements.createPathInput.dataset.autoFilledByTemplate;
        }
    }
    const canFillTitle =
        filesElements.createTitleInput.value.trim().length === 0 ||
        filesElements.createTitleInput.dataset.autoFilledByTemplate === "true";
    if (canFillTitle) {
        filesElements.createTitleInput.value = defaults.titlePattern;
        if (defaults.titlePattern.length > 0) {
            filesElements.createTitleInput.dataset.autoFilledByTemplate = "true";
        } else {
            delete filesElements.createTitleInput.dataset.autoFilledByTemplate;
        }
    }
}

/**
 * Opens the Left drawer `Files` view and Create Folder form inside `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} [folderPrefix] Optional parent folder prefix.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function openFolderDrawer(runtime, folderPrefix = "", paneId) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    pane.windowShell?.setDrawerOpen("left", true);
    pane.windowShell?.activateDrawerView("left", "files");
    const filesElements = pane.drawers.files;
    if (!filesElements) {
        return;
    }
    filesElements.createDocDrawer.hidden = true;
    filesElements.toggleCreateDrawerButton.setAttribute("aria-expanded", "false");
    filesElements.createFolderDrawer.hidden = false;
    filesElements.explorerNewFolderButton.setAttribute("aria-expanded", "true");
    filesElements.createFolderInput.value = folderPrefix ? `${folderPrefix}/` : "";
    focusAndPlaceCaret(filesElements.createFolderInput);
}

/**
 * Rebuilds the `entityLookup` map, nested file tree model, create-entity dropdowns, search filters,
 * and explorer views across all mounted windows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function rebuildLookupAndSelectors(runtime, controllers) {
    const { documentObject, state } = runtime;
    syncCatalogIndexes(state);
    state.bookmarksCatalogVersion = (state.bookmarksCatalogVersion ?? 0) + 1;
    state.tagsVersion = (state.tagsVersion ?? 0) + 1;
    state.fileTree = buildVaultFileTree(
        state.allEntities,
        state.vaultFolders,
        state.vaultFiles
    );
    pruneExpandedFoldersForTree(state.expandedFolders, state.fileTree);
    for (const pane of runtime.getVisiblePanes()) {
        if (pane.drawers.files) {
            populateEntityCreateSelect(
                documentObject,
                pane.drawers.files.createTemplateSelect,
                state.activeSchema,
                state.allEntities
            );
        }
        controllers.renderer?.syncStubTemplateBar?.(pane.paneId);
    }
    controllers.explorer.syncSearchFilters();
    renderFileTree(runtime, controllers);
    controllers.bookmarksTags?.renderBookmarksDrawers?.();
    controllers.bookmarksTags?.renderTagsDrawers?.();
}

/**
 * Renders the Left drawer hierarchical vault file tree for `paneId` (or all windows with a mounted Files drawer).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional single window ID to update.
 */
export function renderFileTree(runtime, controllers, paneId = null) {
    const targetPanes =
        paneId === null || paneId === undefined
            ? runtime.getVisiblePanes()
            : typeof paneId === "string" && paneId.length > 0 && runtime.windows.has(paneId)
              ? [runtime.windows.get(paneId)]
              : [];
    for (const pane of targetPanes) {
        if (pane?.drawers.files) {
            renderFileTreeForPane(runtime, controllers, pane);
        }
    }
}

/**
 * Collapses all folders when any are expanded (`O(1)` clear), or expands all folders when all are collapsed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function toggleCollapseAllFolders(runtime, controllers) {
    const { state } = runtime;
    if (hasAnyExpandedFolder(state.expandedFolders, state.fileTree)) {
        state.expandedFolders.clear();
    } else {
        const allFolderPaths = collectFolderPaths(state.fileTree);
        state.expandedFolders.clear();
        for (const folderPath of allFolderPaths) {
            state.expandedFolders.add(folderPath);
        }
    }
    renderFileTree(runtime, controllers);
    runtime.markSessionStateDirty();
}

/**
 * Toggles one folder between expanded and collapsed. Collapsing a folder also collapses every
 * nested expanded subfolder beneath it so re-expanding starts with subfolders collapsed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} folderPath Relative folder path.
 */
export function toggleFolderCollapsed(runtime, controllers, folderPath) {
    const normalized = normalizeVaultRelativePath(folderPath);
    if (normalized.length === 0) {
        return;
    }
    if (runtime.state.expandedFolders.has(normalized)) {
        collapseFolderSubtree(runtime.state.expandedFolders, normalized);
    } else {
        expandFolderWithAncestors(runtime.state.expandedFolders, normalized);
    }
    renderFileTree(runtime, controllers);
    runtime.markSessionStateDirty();
}

/**
 * Activates and renders a newly created `.nom` entity in `targetPane`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} targetPane Destination window runtime.
 * @param {EntityDetail} created Created entity detail returned by core.
 * @param {{ cursorBlockId?: string | null, focusTitle: boolean }} options Focus preference after creation.
 * @returns {Promise<void>}
 */
export async function mountNewlyCreatedEntity(runtime, controllers, targetPane, created, options) {
    const { shell, state } = runtime;
    targetPane.loadSequence += 1;
    shell.focusWindow(targetPane.paneId);
    openEntityInWorkspace(state.workspace, created.file.entity.id, {
        blockId: null,
        paneId: targetPane.paneId,
    });
    setActiveViewEditMode(state.workspace, true, targetPane.paneId);
    setActiveViewRawMode(state.workspace, false, targetPane.paneId);

    recordEntityRevision(state, created);
    targetPane.rawTextEditor = null;
    controllers.renderer.disposeActivePluginHost(targetPane.paneId);
    controllers.save.clearRawValidationTimer(targetPane.paneId);
    if (runtime.documentStore) {
        const { instance: doc } = runtime.documentStore.acquire(
            {
                entityId: created.file.entity.id,
                kind: "nom_entity",
                relativePath: created.relativePath,
            },
            targetPane.viewId
        );
        attachPaneToDocument(runtime, controllers, targetPane, doc);
        if (doc.status !== DOCUMENT_STATES.LOADING) {
            doc.transition({
                type: DOCUMENT_EVENTS.RELOAD_REQUESTED,
                vaultGeneration: state.vaultGeneration,
            });
        }
        doc.transition({
            detail: created,
            draftFile: cloneNomFile(created.file),
            entityId: created.file.entity.id,
            indexStatus: created.indexStatus ?? created.stats?.indexStatus ?? "current",
            invalidNom: null,
            kind: "nom_entity",
            lastSavedRawSource: created.rawNom,
            layer2Validation: created.validation ?? null,
            loadSeq: doc.loadSeq,
            nomDiagnostic: null,
            relativePath: created.relativePath,
            renderViews: false,
            revision: created.revision,
            rulesetErrors: created.rulesetErrors ?? [],
            sourceViewId: targetPane.viewId,
            type: DOCUMENT_EVENTS.LOAD_SUCCEEDED,
            vaultFile: null,
            vaultGeneration: state.vaultGeneration,
        });
    } else {
        targetPane.activeDetail = created;
        targetPane.activeInvalidNom = null;
        targetPane.activeNomDiagnostic = null;
        targetPane.activeLayer2Validation = created.validation ?? null;
        targetPane.activeRulesetErrors = created.rulesetErrors ?? [];
        targetPane.activeVaultFile = null;
        targetPane.draftFile = cloneNomFile(created.file);
    }
    targetPane.draftTitle = options.focusTitle
        ? created.title || extractTitleFromRelativePath(created.relativePath)
        : null;
    targetPane.inlineOriginFile = cloneNomFile(created.file);
    targetPane.inlineAutoSaved = false;
    targetPane.editMode = true;
    targetPane.rawMode = false;
    const cursorBlock =
        typeof options.cursorBlockId === "string" && options.cursorBlockId.length > 0
            ? (created.file.entity.blocks.find((block) => block.id === options.cursorBlockId) ??
              null)
            : null;
    const firstBlock = cursorBlock ?? created.file.entity.blocks[0] ?? null;
    targetPane.inlineTarget = options.focusTitle
        ? { kind: "title" }
        : firstBlock
          ? { blockId: firstBlock.id, focusHint: null, kind: "block" }
          : null;
    expandAncestorFolders(state.expandedFolders, created.relativePath);
    commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, created));
    controllers.renderer.renderActiveWorkspace(targetPane.paneId, {
        focusInlineTarget: true,
        syncRawText: true,
    });
    runtime.markSessionStateDirty();
}

/**
 * Returns cached per-pane file tree callbacks so active-row updates and toggles allocate zero closures.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @returns {Record<string, any>}
 */
function acquirePaneFileTreeCallbacks(runtime, controllers, pane) {
    if (pane.fileTreeCallbacks) {
        return pane.fileTreeCallbacks;
    }
    const { state } = runtime;
    const paneId = pane.paneId;
    pane.fileTreeCallbacks = {
        onCancelFolderRename: () => {
            cancelInlineFolderRename(runtime, controllers, paneId);
        },
        onCancelRename: () => {
            cancelInlineFileRename(runtime, controllers, paneId);
        },
        onCommitFolderRename: (folderPath, nextFolderName, options) => {
            void commitInlineFolderRename(
                runtime,
                controllers,
                folderPath,
                nextFolderName,
                options,
                paneId
            );
        },
        onCommitRename: (relativePath, nextDisplayName, options) => {
            void commitInlineFileRename(
                runtime,
                controllers,
                relativePath,
                nextDisplayName,
                options,
                paneId
            );
        },
        onSelectEntity: (entityId, openInNewWindow) => {
            void controllers.navigation.openEntityById(entityId, null, {
                inNewWindow: openInNewWindow,
                paneId,
            });
        },
        onSelectVaultFile: (relativePath, openInNewWindow) => {
            void controllers.navigation.openVaultFileByPath(relativePath, {
                inNewWindow: openInNewWindow,
                paneId,
            });
        },
        onStartFileDrag: (event, itemElement, fileDescriptor) => {
            if (
                (pane.renamingFilePath ?? null) !== null ||
                (pane.renamingFolderPath ?? null) !== null ||
                state.isCommittingRename
            ) {
                return;
            }
            pane.fileDragController?.beginDrag(event, {
                displayName: fileDescriptor.displayName,
                dragKind: "file",
                entityId: fileDescriptor.entityId ?? null,
                itemElement,
                onDropToFolder: (sourceRelativePath, targetFolderPath) => {
                    void moveFileToFolder(
                        runtime,
                        controllers,
                        sourceRelativePath,
                        targetFolderPath
                    );
                },
                relativePath: fileDescriptor.relativePath,
            });
        },
        onStartFolderDrag: (event, itemElement, folderDescriptor) => {
            if (
                (pane.renamingFilePath ?? null) !== null ||
                (pane.renamingFolderPath ?? null) !== null ||
                state.isCommittingRename
            ) {
                return;
            }
            pane.fileDragController?.beginDrag(event, {
                displayName: folderDescriptor.displayName,
                dragKind: "folder",
                itemElement,
                onDropToFolder: (sourceFolderPath, targetFolderPath) => {
                    void moveFolderToFolder(
                        runtime,
                        controllers,
                        sourceFolderPath,
                        targetFolderPath
                    );
                },
                relativePath: folderDescriptor.folderPath,
            });
        },
        onStartFolderRename: (folderPath) => {
            startInlineFolderRename(runtime, controllers, folderPath, paneId);
        },
        onStartRename: (relativePath) => {
            startInlineFileRename(runtime, controllers, relativePath, paneId);
        },
        onToggleFolder: (folderPath) => {
            toggleFolderCollapsed(runtime, controllers, folderPath);
        },
        shouldSuppressClick: () => Boolean(pane.fileDragController?.shouldSuppressClick()),
    };
    return pane.fileTreeCallbacks;
}

/**
 * Renders the file tree inside one window's mounted Left `Files` drawer, deferring work while
 * the tile or Files drawer pane is hidden.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function renderFileTreeForPane(runtime, controllers, pane) {
    const filesElements = pane.drawers.files;
    if (!filesElements) {
        return;
    }
    if (pane.isTileHidden || pane.drawerContainers?.files?.hidden === true) {
        pane.pendingHiddenFileTreeRefresh = true;
        return;
    }
    pane.pendingHiddenFileTreeRefresh = false;
    const { state } = runtime;
    renderVaultFileTree(
        filesElements.documentList,
        state.fileTree,
        {
            activeEntityId: pane.activeDetail?.file.entity.id ?? null,
            activeEntityPath: pane.activeDetail?.relativePath ?? null,
            activeInvalidNomPath: pane.activeInvalidNom?.relativePath ?? null,
            activeVaultFilePath: pane.activeVaultFile?.relativePath ?? null,
            expandedFolders: state.expandedFolders,
            renamingFilePath: pane.renamingFilePath ?? null,
            renamingFolderPath: pane.renamingFolderPath ?? null,
        },
        /** @type {any} */ (acquirePaneFileTreeCallbacks(runtime, controllers, pane))
    );
    syncCutDimmingForContainer(runtime, filesElements.documentList);
}

/**
 * Validates and resolves payload fields from one window's Create Entity drawer inputs.
 * @param {Record<string, any>} filesElements Window files drawer DOM bundle.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {{ relativePath: string | null, selection: string, title: string } | null}
 */
function resolveCreateEntityInputs(filesElements, controllers) {
    const rawTitle = filesElements.createTitleInput.value.trim();
    const rawRelativePath = filesElements.createPathInput.value.trim();
    const hasFullExplicitPath = rawRelativePath.length > 0 && !rawRelativePath.endsWith("/");
    let resolvedRelativePath = hasFullExplicitPath ? rawRelativePath : null;
    let resolvedTitle = rawTitle;

    if (!hasFullExplicitPath) {
        const titleCheck = validateEntityFilenameTitle(rawTitle);
        if (!titleCheck.valid) {
            controllers.save.setNotice(titleCheck.message, "error");
            return null;
        }
        resolvedTitle = titleCheck.trimmed;
        if (rawRelativePath.endsWith("/")) {
            resolvedRelativePath = `${rawRelativePath}${titleCheck.trimmed}.nom`;
        }
    }

    const selection = filesElements.createTemplateSelect.value || "entity:document";
    return {
        relativePath: resolvedRelativePath,
        selection,
        title: resolvedTitle,
    };
}
