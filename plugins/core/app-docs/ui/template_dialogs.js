// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive safe-DOM modals and controllers for `STRAT-DOC-008` template workflows:
 * - Searchable "New from template" picker with `default_folder`, `title_pattern`, `{{prompt:...}}`
 *   inputs, and open-existing handling on path collision
 * - "Apply template to active document" (`append`, `prepend`, `replace`) with single-step Undo
 * - "Save active document as template" (full content or structure-only)
 */

import {
    extractTitleFromRelativePath,
    validateEntityFilenameTitle,
} from "./editor_model.js";
import {
    createFromTemplate as createFromTemplatePromptFallback,
    mountNewlyCreatedEntity,
} from "./explorer_tree_controller.js";
import { computeFixedBlockPolicy } from "./fixed_blocks_model.js";
import {
    buildTemplateFromEntity,
    instantiateTemplateWithMeta,
    resolveTemplateDefaults,
    validateTemplateDefaultFolder,
    validateTemplateTitlePattern,
} from "./nom_ast_helpers.js";
import { buildTextButton } from "./panel_dom.js";
import { executeApplyTemplateToActiveEntity } from "./template_apply_flow.js";
import {
    allocateUniqueTemplateTitle,
    collectTemplates,
    createTemplatePickerController,
    findExistingEntityAtPath,
    resolveTemplateMovePlan,
} from "./template_picker_shared.js";
import {
    focusAndPlaceCaret,
    formatErrorMessage,
    normalizeVaultRelativePath,
    parentFolderPath,
} from "./workspace_helpers.js";
import { allocateUntitledEntityPath } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

const APPLY_MODES = Object.freeze([
    Object.freeze({
        description: "Add template blocks after existing content.",
        label: "Append",
        value: "append",
    }),
    Object.freeze({
        description: "Insert template blocks before existing content.",
        label: "Prepend",
        value: "prepend",
    }),
    Object.freeze({
        description: "Replace existing blocks (undoable via Ctrl+Z).",
        label: "Replace",
        value: "replace",
    }),
]);

/**
 * Closes any currently open template modal tracked on `runtime`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function closeActiveTemplateDialog(runtime) {
    if (runtime.templateDialogHandle !== null && runtime.templateDialogHandle !== undefined) {
        const handle = runtime.templateDialogHandle;
        runtime.templateDialogHandle = null;
        handle.close();
    }
}

/**
 * Instantiates a specific loaded `templateDetail` via the full template dialog when `shell.showDialog`
 * is available, falling back to `shell.showPrompt` in minimal host environments.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail} templateDetail Loaded template detail.
 * @param {string} [paneId] Target window ID.
 * @returns {Promise<void>}
 */
export async function createFromTemplateWithDialog(runtime, controllers, templateDetail, paneId) {
    if (typeof runtime.shell.showDialog !== "function") {
        await createFromTemplatePromptFallback(runtime, controllers, templateDetail, paneId);
        return;
    }
    await openNewFromTemplateDialog(runtime, controllers, {
        initialTemplateDetail: templateDetail,
        initialTemplateId: templateDetail.file.entity.id,
        lockedTemplate: true,
        paneId,
    });
}

/**
 * Opens the "Apply template to active document" dialog for `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID.
 * @param {{
 *   initialTemplateDetail?: EntityDetail | null,
 *   initialTemplateId?: string | null,
 * }} [options] Optional initial template selection.
 * @returns {Promise<void>}
 */
export async function openApplyTemplateDialog(runtime, controllers, paneId, options = {}) {
    const { documentObject, shell, state, transport } = runtime;
    const pane = runtime.getPane(paneId);
    if (pane === null || pane.activeDetail === null) {
        controllers.save.setNotice("Open a .nom document first to apply a template.", "info");
        return;
    }
    const activeDirective = pane.activeDetail.file.entity.directive;
    if (activeDirective === "template") {
        controllers.save.setNotice("Templates cannot be applied onto another template.", "info");
        return;
    }
    if (pane.rawMode) {
        controllers.save.setNotice(
            "Switch out of Raw .nom view before applying a template.",
            "info"
        );
        return;
    }
    if (pane.externalChangeConflict !== null) {
        controllers.save.setNotice(
            "Resolve the external file conflict before applying a template.",
            "info"
        );
        return;
    }
    const targetPolicy = computeFixedBlockPolicy(pane.activeDetail.file.entity);
    if (targetPolicy.entityFixedAll) {
        controllers.save.setNotice(
            "Document structure is locked (fixed=all). Switch to Raw .nom mode to change layout.",
            "info"
        );
        return;
    }
    if (targetPolicy.blockCount > 0 && !targetPolicy.hasAllowedGap && targetPolicy.hasAnyFixedBlock) {
        controllers.save.setNotice(
            "No editable insertion position is available due to fixed block constraints.",
            "info"
        );
        return;
    }
    if (pane.isApplyingTemplate) {
        return;
    }
    if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
        return;
    }
    if (runtime.disposed || pane.activeDetail === null || pane.rawMode) {
        return;
    }

    const compatibleTemplates = collectTemplates(state.allEntities, {
        compatibleDirective: activeDirective,
        preferredFolder: parentFolderPath(pane.activeDetail.relativePath),
    });
    if (compatibleTemplates.length === 0) {
        controllers.save.setNotice(
            `No templates targeting "${activeDirective}" exist in this vault.`,
            "info"
        );
        return;
    }
    if (typeof shell.showDialog !== "function") {
        controllers.save.setNotice("Template dialog is unavailable in this host.", "error");
        return;
    }

    closeActiveTemplateDialog(runtime);
    const capturedGeneration = state.vaultGeneration;
    const targetEntityId = pane.activeDetail.file.entity.id;
    /** @type {{ close: () => void } | null} */
    let ownHandle = null;

    ownHandle = shell.showDialog({
        body: (dialogBody) =>
            mountApplyTemplateModalBody({
                capturedGeneration,
                clearDialogHandle: () => {
                    if (runtime.templateDialogHandle === ownHandle) {
                        runtime.templateDialogHandle = null;
                    }
                },
                compatibleTemplates,
                controllers,
                dialogBody,
                documentObject,
                initialTemplateDetail: options.initialTemplateDetail ?? null,
                initialTemplateId: options.initialTemplateId ?? null,
                pane,
                runtime,
                targetEntityId,
                transport,
            }),
        title: `Apply template to "${pane.activeDetail.title || targetEntityId}"`,
        width: "md",
    });
    runtime.templateDialogHandle = ownHandle;
}

/**
 * Opens the searchable "New from template" modal (or single-template create modal when
 * `options.lockedTemplate` is true).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{
 *   folderPrefix?: string,
 *   initialTemplateDetail?: EntityDetail | null,
 *   initialTemplateId?: string | null,
 *   initialTitle?: string,
 *   lockedTemplate?: boolean,
 *   paneId?: string,
 * }} [options] Launch configuration.
 * @returns {Promise<void>}
 */
export async function openNewFromTemplateDialog(runtime, controllers, options = {}) {
    const { documentObject, shell, state, transport } = runtime;
    const pane = runtime.getPane(options.paneId);
    if (pane === null || !(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
        return;
    }
    if (runtime.disposed) {
        return;
    }

    const folderPrefix = normalizeVaultRelativePath(options.folderPrefix ?? "");
    const templates = collectTemplates(state.allEntities, { preferredFolder: folderPrefix });
    const hasInitialDetail = Boolean(options.initialTemplateDetail);
    if (templates.length === 0 && !hasInitialDetail) {
        controllers.save.setNotice(
            "No templates found in this vault. Create a template first.",
            "info"
        );
        return;
    }
    if (typeof shell.showDialog !== "function") {
        const targetId = options.initialTemplateId ?? templates[0]?.id ?? null;
        if (targetId === null) {
            return;
        }
        try {
            const detail = options.initialTemplateDetail ?? (await transport.getEntity(targetId));
            await createFromTemplatePromptFallback(runtime, controllers, detail, pane.paneId);
        } catch (error) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
        return;
    }

    closeActiveTemplateDialog(runtime);
    const capturedGeneration = state.vaultGeneration;
    const lockedTitle = options.initialTemplateDetail
        ? `Create from template "${options.initialTemplateDetail.title || options.initialTemplateDetail.file.entity.id}"`
        : "New from template";
    /** @type {{ close: () => void } | null} */
    let ownHandle = null;

    ownHandle = shell.showDialog({
        body: (dialogBody) =>
            mountNewFromTemplateModalBody({
                capturedGeneration,
                clearDialogHandle: () => {
                    if (runtime.templateDialogHandle === ownHandle) {
                        runtime.templateDialogHandle = null;
                    }
                },
                controllers,
                dialogBody,
                documentObject,
                folderPrefix,
                initialTemplateDetail: options.initialTemplateDetail ?? null,
                initialTemplateId: options.initialTemplateId ?? null,
                initialTitle: options.initialTitle ?? "",
                lockedTemplate: Boolean(options.lockedTemplate),
                pane,
                runtime,
                templates,
                transport,
            }),
        title: lockedTitle,
        width: "md",
    });
    runtime.templateDialogHandle = ownHandle;
}

/**
 * Opens the "Save active document as template" dialog for `paneId` or an explicit `entityId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {{ entityId?: string | null, paneId?: string }} [options] Target entity options.
 * @returns {Promise<void>}
 */
export async function openSaveAsTemplateDialog(runtime, controllers, options = {}) {
    const { documentObject, shell, state, transport } = runtime;
    const pane = runtime.getPane(options.paneId);
    if (pane === null) {
        return;
    }
    if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
        return;
    }
    if (runtime.disposed) {
        return;
    }

    const capturedGeneration = state.vaultGeneration;
    /** @type {EntityDetail | null} */
    let sourceDetail = null;
    if (
        typeof options.entityId === "string" &&
        options.entityId.length > 0 &&
        pane.activeDetail?.file.entity.id !== options.entityId
    ) {
        try {
            sourceDetail = await transport.getEntity(options.entityId);
        } catch (error) {
            controllers.save.setNotice(formatErrorMessage(error), "error");
            return;
        }
    } else {
        sourceDetail = pane.activeDetail;
    }
    if (runtime.disposed || state.vaultGeneration !== capturedGeneration || sourceDetail === null) {
        if (!runtime.disposed && sourceDetail === null) {
            controllers.save.setNotice(
                "Open a .nom document first to save it as a template.",
                "info"
            );
        }
        return;
    }
    if (typeof shell.showDialog !== "function") {
        controllers.save.setNotice("Save as template dialog is unavailable in this host.", "error");
        return;
    }

    closeActiveTemplateDialog(runtime);
    /** @type {{ close: () => void } | null} */
    let ownHandle = null;

    ownHandle = shell.showDialog({
        body: (dialogBody) =>
            mountSaveAsTemplateModalBody({
                capturedGeneration,
                clearDialogHandle: () => {
                    if (runtime.templateDialogHandle === ownHandle) {
                        runtime.templateDialogHandle = null;
                    }
                },
                controllers,
                dialogBody,
                documentObject,
                pane,
                runtime,
                sourceDetail,
                transport,
            }),
        title: "Save as template",
        width: "md",
    });
    runtime.templateDialogHandle = ownHandle;
}

/**
 * Builds a labeled text input wrapper used across template modal forms.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   ariaLabel: string,
 *   className?: string,
 *   id: string,
 *   label: string,
 *   placeholder?: string,
 *   value?: string,
 * }} config Input metadata.
 * @returns {{ input: HTMLInputElement, wrap: HTMLLabelElement }}
 */
function buildDialogTextField(documentObject, config) {
    const wrap = documentObject.createElement("label");
    wrap.className = "template-dialog-field";
    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "template-dialog-field-label";
    labelSpan.textContent = config.label;
    const input = documentObject.createElement("input");
    input.type = "text";
    input.id = config.id;
    input.className = config.className ? `text-input ${config.className}` : "text-input";
    input.dataset.nomPlainInput = "true";
    input.setAttribute("aria-label", config.ariaLabel);
    if (config.placeholder) {
        input.placeholder = config.placeholder;
    }
    if (typeof config.value === "string") {
        input.value = config.value;
    }
    wrap.append(labelSpan, input);
    return { input, wrap };
}

/**
 * Mounts the Apply Template modal body and returns its cleanup function.
 * @param {{
 *   capturedGeneration: number,
 *   clearDialogHandle: () => void,
 *   compatibleTemplates: Array<EntitySummary>,
 *   controllers: AppBaseControllers,
 *   dialogBody: HTMLElement,
 *   documentObject: Document,
 *   initialTemplateDetail: EntityDetail | null,
 *   initialTemplateId: string | null,
 *   pane: AppBasePaneRuntime,
 *   runtime: AppBaseRuntime,
 *   targetEntityId: string,
 *   transport: Readonly<ScopedPluginTransport>,
 * }} params Modal mount dependencies.
 * @returns {() => void}
 */
function mountApplyTemplateModalBody(params) {
    const {
        capturedGeneration,
        clearDialogHandle,
        compatibleTemplates,
        controllers,
        dialogBody,
        documentObject,
        initialTemplateDetail,
        initialTemplateId,
        pane,
        runtime,
        targetEntityId,
        transport,
    } = params;

    let disposed = false;
    const applyNow = new Date();
    const isEmptyTarget = (pane.activeDetail?.file.entity.blocks?.length ?? 0) === 0;
    /** @type {"append" | "prepend" | "replace"} */
    let selectedMode = "append";
    let userToggledMove = false;
    let preferredMoveChecked = true;
    /** @type {Map<string, string>} */
    const promptValues = new Map();

    const form = documentObject.createElement("form");
    form.className = "template-dialog-form";

    const errorBanner = documentObject.createElement("p");
    errorBanner.className = "template-dialog-error";
    errorBanner.hidden = true;

    const submitButton = buildTextButton(
        documentObject,
        "Apply template",
        "btn btn-primary",
        "submit",
        "apply-template-submit"
    );

    const moveRow = documentObject.createElement("div");
    moveRow.className = "template-dialog-move-row";
    moveRow.hidden = true;
    const moveLabel = documentObject.createElement("label");
    moveLabel.className = "template-dialog-checkbox";
    const moveCheckbox = documentObject.createElement("input");
    moveCheckbox.type = "checkbox";
    moveCheckbox.id = "apply-template-move-checkbox";
    moveCheckbox.checked = true;
    const moveText = documentObject.createElement("span");
    moveText.textContent = "Move to default folder";
    moveLabel.append(moveCheckbox, moveText);
    const moveNote = documentObject.createElement("p");
    moveNote.className = "muted-note template-dialog-move-note";
    moveNote.hidden = true;
    moveRow.append(moveLabel, moveNote);

    const expandLabel = documentObject.createElement("label");
    expandLabel.className = "template-dialog-checkbox";
    const expandCheckbox = documentObject.createElement("input");
    expandCheckbox.type = "checkbox";
    expandCheckbox.id = "apply-template-expand-checkbox";
    expandCheckbox.checked = true;
    const expandText = documentObject.createElement("span");
    expandText.textContent = "Expand placeholders ({{title}}, {{date}}, prompts)";
    expandLabel.append(expandCheckbox, expandText);

    const syncMoveOption = (detail) => {
        if (detail === null || pane.activeDetail === null) {
            moveRow.hidden = true;
            return;
        }
        const movePlan = resolveTemplateMovePlan(pane.activeDetail, detail, runtime.state, {
            expandPlaceholders: Boolean(expandCheckbox.checked),
            now: applyNow,
            promptValues,
        });
        if (!movePlan.needsMove) {
            moveRow.hidden = true;
            return;
        }
        moveRow.hidden = false;
        moveText.textContent = `Move to ${movePlan.destinationFolder}/`;
        if (movePlan.collisionPath !== null) {
            moveCheckbox.checked = false;
            moveCheckbox.disabled = true;
            moveNote.textContent = `Cannot move: ${movePlan.collisionPath} already exists. Blocks will be applied in place.`;
            moveNote.hidden = false;
            return;
        }
        if (movePlan.pathTooLong) {
            moveCheckbox.checked = false;
            moveCheckbox.disabled = true;
            moveNote.textContent =
                "Cannot move: destination path exceeds the 1024-byte limit. Blocks will be applied in place.";
            moveNote.hidden = false;
            return;
        }
        moveCheckbox.disabled = false;
        moveCheckbox.checked = userToggledMove ? preferredMoveChecked : true;
        moveNote.hidden = true;
    };

    const picker = createTemplatePickerController({
        capturedGeneration,
        documentObject,
        errorBanner,
        form,
        includeTitlePatternPrompts: false,
        initialTemplateDetail,
        initialTemplateId,
        isDisposed: () => disposed,
        listAriaLabel: "Compatible templates",
        onDetailReady: (detail) => syncMoveOption(detail),
        onPromptChange: () => syncMoveOption(picker.getSelectedDetail()),
        onSelectionChanged: () => {
            userToggledMove = false;
            preferredMoveChecked = true;
        },
        promptValues,
        runtime,
        submitButton,
        templates: compatibleTemplates,
        transport,
    });

    const modeSection = documentObject.createElement("div");
    modeSection.className = "template-dialog-mode-section";
    modeSection.hidden = isEmptyTarget;
    const modeHeading = documentObject.createElement("div");
    modeHeading.className = "template-dialog-section-label";
    modeHeading.textContent = "Insertion mode";
    modeSection.appendChild(modeHeading);

    const modeGroup = documentObject.createElement("div");
    modeGroup.className = "segmented-row template-mode-row";
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Template insertion mode");
    const modeNote = documentObject.createElement("p");
    modeNote.className = "muted-note template-mode-note";
    modeNote.textContent = APPLY_MODES[0].description;

    const targetPolicy = computeFixedBlockPolicy(pane.activeDetail?.file.entity);
    const hasFixedBlocks = targetPolicy.hasAnyFixedBlock;
    /** @type {Array<HTMLButtonElement>} */
    const modeButtons = [];
    for (const option of APPLY_MODES) {
        const isDisabledOption = option.value === "replace" && hasFixedBlocks;
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-xs";
        button.dataset.applyMode = option.value;
        button.textContent = option.label;
        button.disabled = isDisabledOption;
        if (isDisabledOption) {
            button.title = "Unavailable while document contains fixed blocks";
        }
        button.setAttribute("aria-pressed", String(option.value === selectedMode));
        button.addEventListener("click", () => {
            if (isDisabledOption) {
                return;
            }
            selectedMode = option.value;
            for (const candidate of modeButtons) {
                candidate.setAttribute(
                    "aria-pressed",
                    String(candidate.dataset.applyMode === selectedMode)
                );
            }
            modeNote.textContent = option.description;
        });
        modeButtons.push(button);
        modeGroup.appendChild(button);
    }
    modeSection.append(modeGroup, modeNote);
    form.appendChild(modeSection);

    const mergeTagsLabel = documentObject.createElement("label");
    mergeTagsLabel.className = "template-dialog-checkbox";
    const mergeTagsCheckbox = documentObject.createElement("input");
    mergeTagsCheckbox.type = "checkbox";
    mergeTagsCheckbox.checked = true;
    const mergeTagsText = documentObject.createElement("span");
    mergeTagsText.textContent = "Merge template tags";
    mergeTagsLabel.append(mergeTagsCheckbox, mergeTagsText);
    form.append(moveRow, expandLabel, mergeTagsLabel, errorBanner);

    moveCheckbox.addEventListener("change", () => {
        userToggledMove = true;
        preferredMoveChecked = Boolean(moveCheckbox.checked);
    });
    expandCheckbox.addEventListener("change", () => {
        syncMoveOption(picker.getSelectedDetail());
    });

    const actions = documentObject.createElement("div");
    actions.className = "inline-group template-dialog-actions";
    const cancelButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn",
        "button",
        "apply-template-cancel"
    );
    cancelButton.addEventListener("click", () => closeActiveTemplateDialog(runtime));
    actions.append(submitButton, cancelButton);
    form.appendChild(actions);

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const selectedDetail = picker.getSelectedDetail();
        if (
            disposed ||
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            selectedDetail === null ||
            pane.activeDetail?.file.entity.id !== targetEntityId
        ) {
            return;
        }
        errorBanner.hidden = true;
        submitButton.disabled = true;
        const result = await executeApplyTemplateToActiveEntity(
            runtime,
            controllers,
            pane,
            selectedDetail,
            {
                capturedGeneration,
                expandPlaceholders: Boolean(expandCheckbox.checked),
                isAborted: () => disposed,
                mergeTags: Boolean(mergeTagsCheckbox.checked),
                mode: isEmptyTarget ? "append" : selectedMode,
                moveToDefaultFolder:
                    !moveRow.hidden && !moveCheckbox.disabled && Boolean(moveCheckbox.checked),
                now: applyNow,
                promptValues,
            }
        );
        if (result.saved) {
            closeActiveTemplateDialog(runtime);
            return;
        }
        if (!disposed) {
            if (result.errorMessage) {
                errorBanner.textContent = result.errorMessage;
                errorBanner.hidden = false;
            }
            submitButton.disabled = false;
        }
    });

    dialogBody.appendChild(form);
    picker.startInitialLoad();
    if (picker.filterInput !== null) {
        focusAndPlaceCaret(picker.filterInput);
    }

    return () => {
        disposed = true;
        clearDialogHandle();
    };
}

/**
 * Mounts the New From Template modal body (with optional picker list, live `default_folder` /
 * `title_pattern` preview, `{{prompt:...}}` inputs, and open-existing collision handling).
 * @param {{
 *   capturedGeneration: number,
 *   clearDialogHandle: () => void,
 *   controllers: AppBaseControllers,
 *   dialogBody: HTMLElement,
 *   documentObject: Document,
 *   folderPrefix: string,
 *   initialTemplateDetail: EntityDetail | null,
 *   initialTemplateId: string | null,
 *   initialTitle: string,
 *   lockedTemplate: boolean,
 *   pane: AppBasePaneRuntime,
 *   runtime: AppBaseRuntime,
 *   templates: Array<EntitySummary>,
 *   transport: Readonly<ScopedPluginTransport>,
 * }} params Modal mount dependencies.
 * @returns {() => void}
 */
function mountNewFromTemplateModalBody(params) {
    const {
        capturedGeneration,
        clearDialogHandle,
        controllers,
        dialogBody,
        documentObject,
        folderPrefix,
        initialTemplateDetail,
        initialTemplateId,
        initialTitle,
        lockedTemplate,
        pane,
        runtime,
        templates,
        transport,
    } = params;

    let disposed = false;
    let userEditedTitle = initialTitle.trim().length > 0;
    let userEditedFolder = folderPrefix.length > 0;
    /** @type {EntitySummary | null} */
    let collidingEntity = null;
    /** @type {Map<string, string>} */
    const promptValues = new Map();
    const creationNow = new Date();

    const form = documentObject.createElement("form");
    form.className = "template-dialog-form";

    const errorBanner = documentObject.createElement("p");
    errorBanner.className = "template-dialog-error";
    errorBanner.hidden = true;

    const submitButton = buildTextButton(
        documentObject,
        "Create",
        "btn btn-primary",
        "submit",
        "template-create-submit"
    );

    const pathGrid = documentObject.createElement("div");
    pathGrid.className = "template-dialog-path-grid";
    const { input: titleInput, wrap: titleWrap } = buildDialogTextField(documentObject, {
        ariaLabel: "New file name",
        id: "template-create-title-input",
        label: "File name",
        placeholder: "Untitled",
        value: initialTitle.trim(),
    });
    const { input: folderInput, wrap: folderWrap } = buildDialogTextField(documentObject, {
        ariaLabel: "Destination folder",
        className: "mono-input",
        id: "template-create-folder-input",
        label: "Folder (optional)",
        placeholder: "Vault root (e.g. tasks)",
        value: folderPrefix,
    });
    pathGrid.append(titleWrap, folderWrap);

    const collisionBanner = documentObject.createElement("div");
    collisionBanner.className = "template-dialog-collision";
    collisionBanner.hidden = true;
    const collisionText = documentObject.createElement("span");
    collisionText.className = "muted-note";
    const openExistingButton = buildTextButton(
        documentObject,
        "Open existing",
        "btn btn-primary btn-xs",
        "button",
        "template-open-existing-button"
    );
    collisionBanner.append(collisionText, openExistingButton);

    const syncCollisionState = () => {
        const cleanTitle = titleInput.value.trim();
        let candidatePath = "";
        if (cleanTitle.length > 0) {
            const normalizedFolder = normalizeVaultRelativePath(folderInput.value);
            const fileName = cleanTitle.toLowerCase().endsWith(".nom")
                ? cleanTitle
                : `${cleanTitle}.nom`;
            candidatePath =
                normalizedFolder.length > 0 ? `${normalizedFolder}/${fileName}` : fileName;
        }
        collidingEntity =
            candidatePath.length > 0
                ? findExistingEntityAtPath(runtime.state, candidatePath)
                : null;
        if (collidingEntity !== null) {
            collisionText.textContent = `A file already exists at ${collidingEntity.relativePath}.`;
            collisionBanner.hidden = false;
        } else {
            collisionBanner.hidden = true;
        }
    };

    const syncDefaultsFromDetail = (detail) => {
        if (detail === null) {
            return;
        }
        const resolvedDefaults = resolveTemplateDefaults(detail, {
            now: creationNow,
            promptValues,
        });
        if (!userEditedFolder) {
            folderInput.value = resolvedDefaults.defaultFolder;
        }
        if (!userEditedTitle) {
            if (resolvedDefaults.titlePattern.length > 0) {
                titleInput.value = resolvedDefaults.titlePattern;
            } else {
                const targetFolder = normalizeVaultRelativePath(folderInput.value);
                const fallbackPath = allocateUntitledEntityPath(
                    runtime.state.allEntities,
                    targetFolder
                );
                titleInput.value = extractTitleFromRelativePath(fallbackPath);
            }
        }
        submitButton.textContent = `Create ${resolvedDefaults.targetEntity}`;
        syncCollisionState();
    };

    const picker = createTemplatePickerController({
        capturedGeneration,
        documentObject,
        errorBanner,
        form,
        includeTitlePatternPrompts: false,
        initialTemplateDetail,
        initialTemplateId,
        isDisposed: () => disposed,
        listAriaLabel: "Vault templates",
        lockedTemplate,
        onDetailReady: (detail) => syncDefaultsFromDetail(detail),
        onPromptChange: () => syncDefaultsFromDetail(picker.getSelectedDetail()),
        onSelectionChanged: () => {
            if (!initialTitle) {
                userEditedTitle = false;
            }
            if (folderPrefix.length === 0) {
                userEditedFolder = false;
            }
        },
        promptValues,
        runtime,
        submitButton,
        templates,
        transport,
    });

    const actions = documentObject.createElement("div");
    actions.className = "inline-group template-dialog-actions";
    const cancelButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn",
        "button",
        "template-create-cancel"
    );
    cancelButton.addEventListener("click", () => closeActiveTemplateDialog(runtime));
    actions.append(submitButton, cancelButton);
    form.append(pathGrid, collisionBanner, errorBanner, actions);

    openExistingButton.addEventListener("click", () => {
        if (collidingEntity === null) {
            return;
        }
        const existingId = collidingEntity.id;
        closeActiveTemplateDialog(runtime);
        void controllers.navigation.openEntityById(existingId, null, { paneId: pane.paneId });
    });

    titleInput.addEventListener("input", () => {
        userEditedTitle = true;
        errorBanner.hidden = true;
        syncCollisionState();
    });
    folderInput.addEventListener("input", () => {
        userEditedFolder = true;
        errorBanner.hidden = true;
        syncCollisionState();
    });

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const selectedDetail = picker.getSelectedDetail();
        if (
            disposed ||
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            selectedDetail === null
        ) {
            return;
        }
        errorBanner.hidden = true;

        const rawTitleInput = titleInput.value.trim();
        const candidateStem = rawTitleInput.toLowerCase().endsWith(".nom")
            ? rawTitleInput.slice(0, -4)
            : rawTitleInput;
        const titleCheck = validateEntityFilenameTitle(candidateStem);
        if (!titleCheck.valid) {
            errorBanner.textContent = titleCheck.message ?? "Invalid file name.";
            errorBanner.hidden = false;
            return;
        }

        const folderCheck = validateTemplateDefaultFolder(folderInput.value);
        if (!folderCheck.valid || folderCheck.normalized.includes("{{")) {
            errorBanner.textContent =
                folderCheck.message ?? "Destination folder contains invalid characters.";
            errorBanner.hidden = false;
            return;
        }

        const relativePath =
            folderCheck.normalized.length > 0
                ? `${folderCheck.normalized}/${titleCheck.trimmed}.nom`
                : `${titleCheck.trimmed}.nom`;

        const existingAtTarget = findExistingEntityAtPath(runtime.state, relativePath);
        if (existingAtTarget !== null) {
            collidingEntity = existingAtTarget;
            collisionText.textContent = `A file already exists at ${existingAtTarget.relativePath}.`;
            collisionBanner.hidden = false;
            errorBanner.textContent =
                "Choose another file name or click Open existing to open the existing file.";
            errorBanner.hidden = false;
            return;
        }

        submitButton.disabled = true;
        try {
            const { cursorBlockId, request } = instantiateTemplateWithMeta(
                selectedDetail,
                runtime.state.activeSchema,
                titleCheck.trimmed,
                relativePath,
                {
                    now: creationNow,
                    promptValues,
                }
            );
            const created = await transport.createEntity(request);
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return;
            }
            closeActiveTemplateDialog(runtime);
            await mountNewlyCreatedEntity(runtime, controllers, pane, created, {
                cursorBlockId,
                focusTitle: cursorBlockId === null && !userEditedTitle,
            });
            controllers.save.setNotice(
                `Created ${created.relativePath} from template ${selectedDetail.title || selectedDetail.file.entity.id}.`,
                "success"
            );
        } catch (error) {
            if (!disposed) {
                errorBanner.textContent = formatErrorMessage(error);
                errorBanner.hidden = false;
                submitButton.disabled = false;
            }
        }
    });

    dialogBody.appendChild(form);
    picker.startInitialLoad();
    focusAndPlaceCaret(picker.filterInput ?? titleInput);

    return () => {
        disposed = true;
        clearDialogHandle();
    };
}

/**
 * Mounts the Save Active Document as Template modal body and returns its cleanup function.
 * @param {{
 *   capturedGeneration: number,
 *   clearDialogHandle: () => void,
 *   controllers: AppBaseControllers,
 *   dialogBody: HTMLElement,
 *   documentObject: Document,
 *   pane: AppBasePaneRuntime,
 *   runtime: AppBaseRuntime,
 *   sourceDetail: EntityDetail,
 *   transport: Readonly<ScopedPluginTransport>,
 * }} params Modal mount dependencies.
 * @returns {() => void}
 */
function mountSaveAsTemplateModalBody(params) {
    const {
        capturedGeneration,
        clearDialogHandle,
        controllers,
        dialogBody,
        documentObject,
        pane,
        runtime,
        sourceDetail,
        transport,
    } = params;

    let disposed = false;
    const sourceTitle =
        sourceDetail.title ||
        extractTitleFromRelativePath(sourceDetail.relativePath) ||
        sourceDetail.file.entity.id;
    const defaultTemplateFolder = "templates";
    const defaultTemplateName = allocateUniqueTemplateTitle(
        runtime.state.allEntities,
        defaultTemplateFolder,
        sourceTitle
    );
    const sourceParentFolder = parentFolderPath(sourceDetail.relativePath);

    const form = documentObject.createElement("form");
    form.className = "template-dialog-form";

    const nameGrid = documentObject.createElement("div");
    nameGrid.className = "template-dialog-path-grid";
    const { input: nameInput, wrap: nameWrap } = buildDialogTextField(documentObject, {
        ariaLabel: "Template name",
        id: "save-template-name-input",
        label: "Template name",
        value: defaultTemplateName,
    });
    const { input: saveFolderInput, wrap: saveFolderWrap } = buildDialogTextField(documentObject, {
        ariaLabel: "Template folder",
        className: "mono-input",
        id: "save-template-folder-input",
        label: "Save in folder",
        value: defaultTemplateFolder,
    });
    nameGrid.append(nameWrap, saveFolderWrap);

    const { input: descInput, wrap: descWrap } = buildDialogTextField(documentObject, {
        ariaLabel: "Template description",
        id: "save-template-desc-input",
        label: "Description (optional)",
        placeholder: "Concise summary shown in template pickers",
    });

    const defaultsGrid = documentObject.createElement("div");
    defaultsGrid.className = "template-dialog-path-grid";
    const { input: defaultFolderInput, wrap: defaultFolderWrap } = buildDialogTextField(
        documentObject,
        {
            ariaLabel: "Default target folder",
            className: "mono-input",
            id: "save-template-default-folder-input",
            label: "Default target folder (optional)",
            placeholder: "e.g. tasks or journal/{{year}}",
            value: sourceParentFolder,
        }
    );
    const { input: titlePatternInput, wrap: titlePatternWrap } = buildDialogTextField(
        documentObject,
        {
            ariaLabel: "Starter title pattern",
            id: "save-template-title-pattern-input",
            label: "Starter title pattern (optional)",
            placeholder: "e.g. {{date}} Meeting notes",
        }
    );
    defaultsGrid.append(defaultFolderWrap, titlePatternWrap);

    const clearContentLabel = documentObject.createElement("label");
    clearContentLabel.className = "template-dialog-checkbox";
    const clearContentCheckbox = documentObject.createElement("input");
    clearContentCheckbox.type = "checkbox";
    clearContentCheckbox.id = "save-template-clear-content";
    const clearContentText = documentObject.createElement("span");
    clearContentText.textContent =
        "Structure only (clear body text, property values, and reset checkboxes)";
    clearContentLabel.append(clearContentCheckbox, clearContentText);

    const errorBanner = documentObject.createElement("p");
    errorBanner.className = "template-dialog-error";
    errorBanner.hidden = true;

    const actions = documentObject.createElement("div");
    actions.className = "inline-group template-dialog-actions";
    const submitButton = buildTextButton(
        documentObject,
        "Save as template",
        "btn btn-primary",
        "submit",
        "save-template-submit"
    );
    const cancelButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn",
        "button",
        "save-template-cancel"
    );
    cancelButton.addEventListener("click", () => closeActiveTemplateDialog(runtime));
    actions.append(submitButton, cancelButton);
    form.append(nameGrid, descWrap, defaultsGrid, clearContentLabel, errorBanner, actions);

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (disposed || runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
            return;
        }
        errorBanner.hidden = true;

        const nameCheck = validateEntityFilenameTitle(nameInput.value);
        if (!nameCheck.valid) {
            errorBanner.textContent = nameCheck.message ?? "Invalid template name.";
            errorBanner.hidden = false;
            return;
        }
        const saveFolderCheck = validateTemplateDefaultFolder(saveFolderInput.value);
        if (!saveFolderCheck.valid || saveFolderCheck.normalized.includes("{{")) {
            errorBanner.textContent = saveFolderCheck.message ?? "Invalid template folder.";
            errorBanner.hidden = false;
            return;
        }
        const defaultFolderCheck = validateTemplateDefaultFolder(defaultFolderInput.value);
        if (!defaultFolderCheck.valid) {
            errorBanner.textContent =
                defaultFolderCheck.message ?? "Invalid default target folder.";
            errorBanner.hidden = false;
            return;
        }
        const titlePatternCheck = validateTemplateTitlePattern(titlePatternInput.value);
        if (!titlePatternCheck.valid) {
            errorBanner.textContent =
                titlePatternCheck.message ?? "Invalid starter title pattern.";
            errorBanner.hidden = false;
            return;
        }

        const relativePath =
            saveFolderCheck.normalized.length > 0
                ? `${saveFolderCheck.normalized}/${nameCheck.trimmed}.nom`
                : `${nameCheck.trimmed}.nom`;
        const existingAtTarget = findExistingEntityAtPath(runtime.state, relativePath);
        if (existingAtTarget !== null) {
            errorBanner.textContent = `A file already exists at ${existingAtTarget.relativePath}. Choose another name.`;
            errorBanner.hidden = false;
            return;
        }

        submitButton.disabled = true;
        try {
            const request = buildTemplateFromEntity(sourceDetail, runtime.state.activeSchema, {
                clearContent: Boolean(clearContentCheckbox.checked),
                defaultFolder: defaultFolderCheck.normalized,
                description: descInput.value,
                relativePath,
                title: nameCheck.trimmed,
                titlePattern: titlePatternCheck.trimmed,
            });
            const created = await transport.createEntity(request);
            if (runtime.disposed || runtime.state.vaultGeneration !== capturedGeneration) {
                return;
            }
            closeActiveTemplateDialog(runtime);
            await mountNewlyCreatedEntity(runtime, controllers, pane, created, {
                focusTitle: false,
            });
            controllers.save.setNotice(`Saved template ${created.relativePath}.`, "success");
        } catch (error) {
            if (!disposed) {
                errorBanner.textContent = formatErrorMessage(error);
                errorBanner.hidden = false;
                submitButton.disabled = false;
            }
        }
    });

    dialogBody.appendChild(form);
    focusAndPlaceCaret(nameInput);

    return () => {
        disposed = true;
        clearDialogHandle();
    };
}
