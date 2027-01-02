// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared template application flow and Display/Edit empty-stub quick-apply bar for `app-docs`
 * (`STRAT-DOC-008`, `ADR-0003`):
 * - Renders `.stub-template-bar` on empty (`block_count == 0`) non-template entities
 * - Executes one-click quick template application and modal template application through one
 *   serialized OCC-safe save + optional `default_folder` move pipeline preserving ID and backlinks
 */

import {
    SLOW_DOCS_OP_WARN_MS,
    logDocsDiagnostic,
    measureDurationMs,
    nowPerformanceMs,
} from "./app_docs_runtime.js";
import { moveActiveEntityInPane } from "./explorer_tree_controller.js";
import { computeFixedBlockPolicy } from "./fixed_blocks_model.js";
import {
    applyTemplateToEntityFile,
    extractTemplatePrompts,
    findBlockRule,
    getTemplateFieldMetadata,
} from "./nom_ast_helpers.js";
import { collectTemplates, resolveTemplateMovePlan } from "./template_picker_shared.js";
import { formatErrorMessage, parentFolderPath } from "./workspace_helpers.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

export const MAX_QUICK_STUB_TEMPLATES = 6;

/**
 * Loads `templateId` and applies it to `paneId`'s active empty/existing document in one click when
 * the template requires zero interactive `{{prompt:...}}` inputs, or opens the pre-selected
 * "Apply template..." dialog when prompt values must be collected first.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} templateId Selected template Base62 entity ID.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 * @returns {Promise<void>}
 */
export async function applyTemplateQuickById(runtime, controllers, templateId, paneId) {
    const pane = runtime.getPane(paneId);
    if (
        pane === null ||
        pane.isApplyingTemplate ||
        pane.activeDetail === null ||
        pane.rawMode ||
        pane.externalChangeConflict !== null ||
        pane.activeDetail.file.entity.directive === "template"
    ) {
        return;
    }

    const capturedGeneration = runtime.state.vaultGeneration;
    const targetEntityId = pane.activeDetail.file.entity.id;
    const targetDirective = pane.activeDetail.file.entity.directive;
    if (computeFixedBlockPolicy(pane.activeDetail.file.entity).entityFixedAll) {
        controllers.save.setNotice(
            "Document structure is locked (fixed=all). Switch to Raw .nom mode to change layout.",
            "info"
        );
        return;
    }

    pane.isApplyingTemplate = true;
    syncStubTemplateBar(runtime, controllers, pane);
    let delegatedLock = false;
    try {
        const templateDetail = await runtime.transport.getEntity(templateId);
        if (
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration ||
            pane.rawMode ||
            pane.externalChangeConflict !== null ||
            pane.activeDetail?.file.entity.id !== targetEntityId
        ) {
            return;
        }
        const meta = getTemplateFieldMetadata(templateDetail);
        if (meta.targetEntity !== targetDirective) {
            controllers.save.setNotice(
                `Template targets "${meta.targetEntity}" and is not compatible with "${targetDirective}".`,
                "error"
            );
            return;
        }
        const prompts = extractTemplatePrompts(templateDetail, { includeTitlePattern: false });
        if (prompts.length > 0 && typeof runtime.shell.showDialog === "function") {
            pane.isApplyingTemplate = false;
            syncStubTemplateBar(runtime, controllers, pane);
            delegatedLock = true;
            await controllers.explorer.openApplyTemplateDialog?.(pane.paneId, {
                initialTemplateDetail: templateDetail,
                initialTemplateId: templateDetail.file.entity.id,
            });
            return;
        }
        delegatedLock = true;
        const result = await executeApplyTemplateToActiveEntity(
            runtime,
            controllers,
            pane,
            templateDetail,
            {
                alreadyLocked: true,
                capturedGeneration,
                expandPlaceholders: true,
                mergeTags: true,
                mode: "append",
                moveToDefaultFolder: true,
            }
        );
        if (!result.saved && result.errorMessage) {
            controllers.save.setNotice(result.errorMessage, "error");
        }
    } catch (error) {
        if (!runtime.disposed && runtime.state.vaultGeneration === capturedGeneration) {
            logDocsDiagnostic(runtime, "error", "docs.template_apply_failed", error, {
                action: "quick_apply",
                entityId: targetEntityId,
                paneId: pane.paneId,
                templateId,
            });
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    } finally {
        if (!delegatedLock) {
            pane.isApplyingTemplate = false;
            if (!runtime.disposed) {
                syncStubTemplateBar(runtime, controllers, pane);
            }
        }
    }
}

/**
 * Executes structured template application onto `pane.activeDetail`, wrapping the block mutation in
 * a single `ChangeGroup` / `save_entity` step (for single-step `Ctrl+Z` undo), optionally moving
 * the entity to the template's `default_folder` via `move_entity` while preserving Base62 ID and
 * backlinks, switching to Edit mode, and focusing the first editable block.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {EntityDetail} templateDetail Loaded template detail.
 * @param {{
 *   alreadyLocked?: boolean,
 *   capturedGeneration?: number,
 *   expandPlaceholders?: boolean,
 *   isAborted?: () => boolean,
 *   mergeTags?: boolean,
 *   mode?: "append" | "prepend" | "replace",
 *   moveToDefaultFolder?: boolean,
 *   now?: Date,
 *   promptValues?: Map<string, string> | Record<string, string> | null,
 * }} [options] Application behavior options.
 * @returns {Promise<{ errorMessage: string | null, moved: boolean, saved: boolean }>}
 */
export async function executeApplyTemplateToActiveEntity(
    runtime,
    controllers,
    pane,
    templateDetail,
    options = {}
) {
    const alreadyLocked = Boolean(options.alreadyLocked);
    if (pane === null || (!alreadyLocked && pane.isApplyingTemplate)) {
        return { errorMessage: null, moved: false, saved: false };
    }
    const capturedGeneration =
        typeof options.capturedGeneration === "number"
            ? options.capturedGeneration
            : runtime.state.vaultGeneration;
    const initialTarget = pane.activeDetail;
    if (
        runtime.disposed ||
        initialTarget === null ||
        pane.rawMode ||
        pane.externalChangeConflict !== null ||
        initialTarget.file.entity.directive === "template"
    ) {
        if (alreadyLocked) {
            pane.isApplyingTemplate = false;
            if (!runtime.disposed) {
                syncStubTemplateBar(runtime, controllers, pane);
            }
        }
        return { errorMessage: null, moved: false, saved: false };
    }

    const targetEntityId = initialTarget.file.entity.id;
    const isStillValid = () =>
        !runtime.disposed &&
        !options.isAborted?.() &&
        runtime.state.vaultGeneration === capturedGeneration &&
        !pane.rawMode &&
        pane.externalChangeConflict === null &&
        pane.activeDetail?.file.entity.id === targetEntityId;

    pane.isApplyingTemplate = true;
    syncStubTemplateBar(runtime, controllers, pane);

    /** @type {string | null} */
    let changeGroupId = null;
    const applyStartMs = nowPerformanceMs(runtime);
    try {
        if (!(await controllers.save.ensureActiveChangesSaved(pane.paneId))) {
            return { errorMessage: null, moved: false, saved: false };
        }
        if (!isStillValid() || pane.activeDetail === null) {
            return { errorMessage: null, moved: false, saved: false };
        }

        const targetDetail = pane.activeDetail;
        const expandPlaceholders = options.expandPlaceholders !== false;
        const moveToDefaultFolder = options.moveToDefaultFolder !== false;
        const applyNow = options.now instanceof Date ? options.now : new Date();
        const promptValues = options.promptValues ?? null;
        const movePlan = resolveTemplateMovePlan(targetDetail, templateDetail, runtime.state, {
            expandPlaceholders,
            now: applyNow,
            promptValues,
        });
        const willAttemptMove =
            moveToDefaultFolder &&
            movePlan.needsMove &&
            movePlan.collisionPath === null &&
            !movePlan.pathTooLong;
        const effectiveRelativePath = willAttemptMove
            ? movePlan.destinationPath
            : targetDetail.relativePath;

        const applied = applyTemplateToEntityFile(
            targetDetail,
            templateDetail,
            runtime.state.activeSchema,
            {
                expandPlaceholders,
                mergeTags: options.mergeTags !== false,
                mode: options.mode ?? "append",
                now: applyNow,
                promptValues,
                targetRelativePath: effectiveRelativePath,
            }
        );

        const templateLabel = templateDetail.title || templateDetail.file.entity.id;
        changeGroupId = await beginApplyChangeGroup(runtime, templateLabel);
        if (!isStillValid()) {
            await finalizeApplyChangeGroup(runtime, changeGroupId, false, "aborted");
            changeGroupId = null;
            return { errorMessage: null, moved: false, saved: false };
        }

        const saved = await controllers.save.saveStructuredEntity(
            applied.file,
            `Applied template "${templateLabel}".`,
            null,
            pane.paneId,
            { changeGroupId }
        );
        await finalizeApplyChangeGroup(runtime, changeGroupId, saved, "save_failed");
        changeGroupId = null;
        if (!saved) {
            return { errorMessage: null, moved: false, saved: false };
        }

        const moved = await settlePostApplyMove(runtime, controllers, pane, {
            capturedGeneration,
            movePlan,
            moveToDefaultFolder,
            originalPath: targetDetail.relativePath,
            targetEntityId,
            templateLabel,
            willAttemptMove,
        });

        await focusFirstAppliedBlock(runtime, controllers, pane, {
            applied,
            capturedGeneration,
            targetEntityId,
        });

        const durationMs = measureDurationMs(runtime, applyStartMs);
        logDocsDiagnostic(
            runtime,
            durationMs >= SLOW_DOCS_OP_WARN_MS ? "warn" : "trace",
            "docs.template_apply",
            null,
            {
                action: "apply_template",
                blockCount: Array.isArray(applied.file?.entity?.blocks)
                    ? applied.file.entity.blocks.length
                    : 0,
                duration_ms: durationMs,
                entityId: targetEntityId,
                mode: options.mode ?? "append",
                paneId: pane.paneId,
                status: "ok",
                templateId: templateDetail?.file?.entity?.id,
            }
        );

        return { errorMessage: null, moved, saved: true };
    } catch (error) {
        logDocsDiagnostic(runtime, "error", "docs.template_apply_failed", error, {
            action: "apply_template",
            entityId: targetEntityId,
            paneId: pane.paneId,
            templateId: templateDetail?.file?.entity?.id,
        });
        if (changeGroupId !== null) {
            await finalizeApplyChangeGroup(runtime, changeGroupId, false, "apply_failed");
        }
        return { errorMessage: formatErrorMessage(error), moved: false, saved: false };
    } finally {
        pane.isApplyingTemplate = false;
        if (!runtime.disposed) {
            syncStubTemplateBar(runtime, controllers, pane);
        }
    }
}

/**
 * Synchronizes the `.stub-template-bar` one-click template bar and `#empty-doc-apply-template-button`
 * visibility for `pane`. Visible in both Display and Edit modes on empty (`block_count == 0`)
 * non-template `.nom` entities when at least one compatible template exists.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
export function syncStubTemplateBar(runtime, controllers, pane) {
    const viewport = pane?.viewport;
    if (!viewport?.stubTemplateBar) {
        return;
    }
    const detail = pane.activeDetail;
    const activeEntity = detail !== null ? (pane.draftFile?.entity ?? detail.file.entity) : null;
    const isEligibleStub =
        detail !== null &&
        pane.activeInvalidNom === null &&
        pane.activeVaultFile === null &&
        !pane.rawMode &&
        pane.externalChangeConflict === null &&
        activeEntity !== null &&
        activeEntity.directive !== "template" &&
        !computeFixedBlockPolicy(activeEntity).entityFixedAll &&
        (activeEntity.blocks?.length ?? 0) === 0;

    if (!isEligibleStub) {
        hideStubTemplateBar(viewport);
        return;
    }

    const compatibleTemplates = collectTemplates(runtime.state.allEntities, {
        compatibleDirective: activeEntity.directive,
        preferredFolder: parentFolderPath(detail.relativePath),
    });
    if (compatibleTemplates.length === 0) {
        hideStubTemplateBar(viewport);
        return;
    }

    const { documentObject } = runtime;
    const isBusy = Boolean(pane.isApplyingTemplate);
    const fragment = documentObject.createDocumentFragment();
    for (const summary of compatibleTemplates.slice(0, MAX_QUICK_STUB_TEMPLATES)) {
        fragment.appendChild(
            buildQuickTemplateChipButton(documentObject, summary, isBusy, () => {
                void controllers.explorer.applyTemplateQuickById?.(summary.id, pane.paneId);
            })
        );
    }

    viewport.stubTemplatePicks?.replaceChildren(fragment);
    viewport.stubTemplateBar.hidden = false;
    if (viewport.emptyDocApplyTemplateButton) {
        viewport.emptyDocApplyTemplateButton.hidden = false;
        viewport.emptyDocApplyTemplateButton.disabled = isBusy;
    }
}

/**
 * Starts an optional Core ChangeGroup for applying `templateLabel`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} templateLabel Template display title.
 * @returns {Promise<string | null>}
 */
async function beginApplyChangeGroup(runtime, templateLabel) {
    const transport = runtime.transport;
    if (
        typeof transport.beginChangeGroup !== "function" ||
        typeof transport.finishChangeGroup !== "function"
    ) {
        return null;
    }
    try {
        const group = await transport.beginChangeGroup({
            origin: "user",
            plannedCount: 1,
            title: `Apply template "${templateLabel}"`,
        });
        return group?.changeGroupId ?? null;
    } catch (error) {
        logDocsDiagnostic(runtime, "warn", "docs.template_apply_failed", error, {
            action: "begin_change_group",
        });
        return null;
    }
}

/**
 * Builds one quick-apply template chip button inside `.stub-template-bar`.
 * @param {Document} documentObject DOM document factory.
 * @param {EntitySummary} summary Compatible template summary.
 * @param {boolean} disabled Whether the bar is currently busy applying a template.
 * @param {() => void} onClick Click handler.
 * @returns {HTMLButtonElement}
 */
function buildQuickTemplateChipButton(documentObject, summary, disabled, onClick) {
    const meta = getTemplateFieldMetadata(summary);
    const label = summary.titlePlain || summary.id;
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs stub-template-pick-btn";
    button.dataset.templateId = summary.id;
    button.disabled = disabled;

    const labelSpan = documentObject.createElement("span");
    labelSpan.className = "stub-template-pick-label";
    labelSpan.textContent = label;
    button.appendChild(labelSpan);

    if (meta.defaultFolder.length > 0) {
        const folderSpan = documentObject.createElement("span");
        folderSpan.className = "stub-template-folder-hint";
        folderSpan.textContent = `${meta.defaultFolder}/`;
        button.appendChild(folderSpan);
        button.title = `Apply "${label}" (moves to ${meta.defaultFolder}/)`;
    } else {
        button.title = `Apply "${label}"`;
    }

    button.addEventListener("click", onClick);
    return button;
}

/**
 * Finishes or cancels an optional Core ChangeGroup best-effort.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | null} changeGroupId Active change group ID.
 * @param {boolean} succeeded Whether the save succeeded.
 * @param {string} cancelReason Cancellation reason when `succeeded` is false.
 * @returns {Promise<void>}
 */
async function finalizeApplyChangeGroup(runtime, changeGroupId, succeeded, cancelReason) {
    if (changeGroupId === null) {
        return;
    }
    const transport = runtime.transport;
    try {
        if (succeeded) {
            await transport.finishChangeGroup?.(changeGroupId);
        } else {
            await transport.cancelChangeGroup?.(changeGroupId, cancelReason);
        }
    } catch (error) {
        logDocsDiagnostic(runtime, "warn", "docs.template_apply_failed", error, {
            action: "finalize_change_group",
        });
    }
}

/**
 * Switches `pane` to Edit mode (if currently in Display mode) and focuses the first editable
 * applied block (`cursorBlockId` when editable, otherwise `firstEditableBlockId`).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {{
 *   applied: { cursorBlockId: string | null, firstEditableBlockId: string | null },
 *   capturedGeneration: number,
 *   targetEntityId: string,
 * }} context Post-save focus context.
 * @returns {Promise<void>}
 */
async function focusFirstAppliedBlock(runtime, controllers, pane, context) {
    const { applied, capturedGeneration, targetEntityId } = context;
    if (
        runtime.disposed ||
        runtime.state.vaultGeneration !== capturedGeneration ||
        pane.activeDetail?.file.entity.id !== targetEntityId ||
        pane.rawMode
    ) {
        return;
    }
    if (!pane.editMode) {
        await controllers.navigation.setEditMode(true, pane.paneId);
    }
    if (
        runtime.disposed ||
        runtime.state.vaultGeneration !== capturedGeneration ||
        pane.activeDetail?.file.entity.id !== targetEntityId ||
        pane.rawMode
    ) {
        return;
    }

    const activeEntity = pane.draftFile?.entity ?? pane.activeDetail.file.entity;
    const focusBlockId = resolveFocusBlockId(
        activeEntity,
        runtime.state.activeSchema,
        applied.cursorBlockId,
        applied.firstEditableBlockId
    );
    if (focusBlockId !== null) {
        await controllers.inline.startInlineEdit(
            { blockId: focusBlockId, focusHint: null, kind: "block" },
            pane.paneId
        );
    }
}

/**
 * Hides `.stub-template-bar` and clears quick-pick buttons only when non-empty to avoid redundant
 * DOM churn on non-stub renders.
 * @param {Record<string, any>} viewport Pane viewport DOM references.
 */
function hideStubTemplateBar(viewport) {
    if (!viewport.stubTemplateBar.hidden) {
        viewport.stubTemplateBar.hidden = true;
    }
    if ((viewport.stubTemplatePicks?.childNodes?.length ?? 0) > 0) {
        viewport.stubTemplatePicks.replaceChildren();
    }
    if (viewport.emptyDocApplyTemplateButton && !viewport.emptyDocApplyTemplateButton.hidden) {
        viewport.emptyDocApplyTemplateButton.hidden = true;
    }
}

/**
 * Resolves the editable block ID to focus after applying a template, preferring an editable
 * `cursorBlockId` and falling back to `firstEditableBlockId`.
 * @param {NomEntity} activeEntity Active persisted entity node.
 * @param {ActiveSchema | null | undefined} schema Active compiled ruleset schema.
 * @param {string | null} cursorBlockId Candidate block marked with `{{cursor}}`.
 * @param {string | null} firstEditableBlockId Precomputed first editable inserted block ID.
 * @returns {string | null}
 */
function resolveFocusBlockId(activeEntity, schema, cursorBlockId, firstEditableBlockId) {
    if (cursorBlockId !== null) {
        const cursorBlock =
            activeEntity.blocks.find((block) => block.id === cursorBlockId) ?? null;
        if (
            cursorBlock !== null &&
            cursorBlock.directive !== "divider" &&
            (!schema || findBlockRule(schema, activeEntity.directive, cursorBlock.directive) !== null)
        ) {
            return cursorBlockId;
        }
    }
    return firstEditableBlockId;
}

/**
 * Executes the optional post-apply `default_folder` move and reports any move/collision outcome.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {{
 *   capturedGeneration: number,
 *   movePlan: ReturnType<typeof resolveTemplateMovePlan>,
 *   moveToDefaultFolder: boolean,
 *   originalPath: string,
 *   targetEntityId: string,
 *   templateLabel: string,
 *   willAttemptMove: boolean,
 * }} context Post-save relocation context.
 * @returns {Promise<boolean>}
 */
async function settlePostApplyMove(runtime, controllers, pane, context) {
    const {
        capturedGeneration,
        movePlan,
        moveToDefaultFolder,
        originalPath,
        targetEntityId,
        templateLabel,
        willAttemptMove,
    } = context;
    if (!moveToDefaultFolder || !movePlan.needsMove) {
        return false;
    }
    if (movePlan.collisionPath !== null) {
        controllers.save.setNotice(
            `Applied template "${templateLabel}". Kept at ${originalPath} because ${movePlan.collisionPath} already exists.`,
            "info"
        );
        return false;
    }
    if (movePlan.pathTooLong) {
        controllers.save.setNotice(
            `Applied template "${templateLabel}". Kept at ${originalPath} because ${movePlan.destinationPath} exceeds the 1024-byte path limit.`,
            "info"
        );
        return false;
    }
    if (
        !willAttemptMove ||
        runtime.disposed ||
        runtime.state.vaultGeneration !== capturedGeneration ||
        pane.activeDetail?.file.entity.id !== targetEntityId
    ) {
        return false;
    }

    const moveOutcome = await moveActiveEntityInPane(
        runtime,
        controllers,
        pane,
        movePlan.destinationPath,
        {
            skipRender: false,
            suppressErrorNotice: true,
            suppressSuccessNotice: true,
        }
    );
    if (moveOutcome.moved && moveOutcome.detail !== null) {
        controllers.save.setNotice(
            `Applied template "${templateLabel}" and moved to ${moveOutcome.detail.relativePath}.`,
            "success"
        );
        return true;
    }
    if (!moveOutcome.isConflict && !runtime.disposed) {
        controllers.save.setNotice(
            `Applied template "${templateLabel}". Kept at ${originalPath} (${moveOutcome.errorMessage || "could not move file"}).`,
            "info"
        );
    }
    return false;
}
