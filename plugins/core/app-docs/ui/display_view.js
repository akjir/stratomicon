// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Entity-blind Display and Edit mode frame for `.nom` entities.
 * Delegates entity and Top-Level Block rendering to `STRAT-PLUGIN 0.4.0` Web Components via
 * `shell.nomViews`, falling back cleanly to `schema_form_view.js` for ruleset-only or unknown entities,
 * and supports keyed in-place block-slot transitions (`setInlineTarget` / `patchBlocks`) so entering
 * or exiting inline edit keeps all untouched sibling blocks and plugin Web Components alive.
 */

import { mountDisplayBlockCard } from "./display_block_frame.js";
import { renderInlineTitle, renderValidationBanner } from "./display_header_view.js";
import { computeHeadingNumbers } from "./editor_model.js";
import { blocksEqualShallowContent } from "./entity_patch_diff.js";
import {
    computeFixedBlockPolicy,
    getBlockFixedMode,
    getEntityFixedMode,
} from "./fixed_blocks_model.js";
import {
    cloneNomAst,
    findBlockRulesForEntityNode,
    findEntityRule,
    nomAstEqual,
} from "./nom_ast_helpers.js";
import { renderGenericEntityView } from "./schema_form_view.js";
import { syncAutoSizeTextareas } from "./views.js";

/** @type {WeakMap<Map<string, EntitySummary>, { entities: Array<EntitySummary>, revision: number, size: number }>} */
const CACHED_ENTITIES_BY_LOOKUP = new WeakMap();
const DOCUMENT_KNOWN_FIELDS = new Set(["aliases", "doc_spec", "tags", "template"]);
const TEMPLATE_KNOWN_FIELDS = new Set([
    "default_folder",
    "description",
    "tags",
    "target_entity",
    "template_spec",
    "title_pattern",
]);

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 * @typedef {{
 *   focusTarget: HTMLElement | null,
 *   handled: boolean,
 *   ready: Promise<HTMLElement | null> | null,
 * }} DisplayInPlaceTransitionResult
 * @typedef {{
 *   catalogRevision?: number,
 *   detail?: EntityDetail,
 *   draftFile?: NomFile,
 *   draftTitle?: string | null,
 *   editingTarget?: AppBaseInlineTarget | null,
 *   entityLookup?: Map<string, EntitySummary>,
 *   highlightedBlockId?: string | null,
 *   readOnly?: boolean,
 * }} DisplayPatchOptions
 * @typedef {{
 *   block: NomBlock,
 *   blockId: string,
 *   blockIndex: number,
 *   controller: { setReadOnly: (nextReadOnly: boolean, nextAllowedBlockRules: Array<BlockRule>, nextHighlightedBlockId: string | null) => void } | null,
 *   handleEntry: { handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext } | null,
 *   mountSeq: number,
 *   renderedBlock: NomBlock | null,
 *   slotContainer: HTMLElement,
 * }} MountedBlockSlotEntry
 */

/**
 * Renders the entity title, optional Layer 2 validation banner, entity view, and Top-Level Block
 * stack via `shell.nomViews` (with generic `ActiveSchema` fallback).
 * @param {{ blocksContainer: HTMLElement, headerMetaContainer?: HTMLElement | null, titleContainer: HTMLElement, validationContainer?: HTMLElement | null }} containers Display DOM targets.
 * @param {EntityDetail} detail Persisted `.nom` entity detail payload from core.
 * @param {NomFile} draftFile Mutable working draft `.nom` file AST.
 * @param {{ activeSchema?: ActiveSchema | null, catalogRevision?: number, createIcon?: ShellPluginApi["createIcon"] | null, draftTitle?: string | null, editingTarget: AppBaseInlineTarget | null, globalObject?: StratomiconGlobalObject | null, highlightedBlockId: string | null, isStale?: () => boolean, nomViews?: Readonly<ShellNomViewsApi> | null, onOpenPluginSettings?: (() => void) | null, readOnly?: boolean, theme?: string, ui?: Readonly<StratomiconUiApi> | null, vaultEpoch?: number | null }} viewState Active display UI state.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interactive inline-edit and persistence callbacks.
 * @returns {{ dispose: () => void, focusTarget: HTMLElement | null, patchBlocks: (options?: DisplayPatchOptions) => DisplayInPlaceTransitionResult, ready: Promise<HTMLElement | null>, rerenderEditingBlock: (nextFocusHint?: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean }, setInlineTarget: (nextEditingTarget: AppBaseInlineTarget | null, options?: DisplayPatchOptions) => DisplayInPlaceTransitionResult, trimMemory: () => void, updateReadOnly: (nextReadOnly: boolean, updateOptions?: { detail?: EntityDetail, draftFile?: NomFile, highlightedBlockId?: string | null }) => boolean, updateTheme: (nextTheme: string) => void }}
 */
export function renderDisplayWorkspace(
    containers,
    detail,
    draftFile,
    viewState,
    entityLookup,
    callbacks
) {
    const documentObject = containers.blocksContainer.ownerDocument;
    const headerMetaContainer = containers.headerMetaContainer ?? null;
    let currentDetail = detail;
    let currentFile = draftFile ?? detail.file;
    let currentEntity = currentFile.entity;
    let renderedEntityFields = cloneNomAst(
        Array.isArray(currentEntity.fields) ? currentEntity.fields : []
    );
    let renderedEntityFixedMode = getEntityFixedMode(currentEntity);
    let currentReadOnly = Boolean(viewState.readOnly);
    let currentEditingTarget = currentReadOnly ? null : viewState.editingTarget;
    let currentDraftTitle = viewState.draftTitle ?? null;
    let currentHighlightedBlockId = viewState.highlightedBlockId ?? null;
    let currentTheme = viewState.theme ?? "dark";
    let currentEntityLookup = entityLookup;
    let currentCatalogRevision =
        typeof viewState.catalogRevision === "number" ? viewState.catalogRevision : null;
    let currentEntities = resolveEntitiesSnapshot(entityLookup, currentCatalogRevision);
    let disposed = false;
    let initialMountSettled = false;
    /** @type {((nextFocusHint: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean }) | null} */
    let activeBlockRerender = null;
    /** @type {{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext } | null} */
    let entityHandleEntry = null;
    /** @type {Map<string, MountedBlockSlotEntry>} */
    const mountedSlotsById = new Map();

    const isRenderStale = () =>
        disposed || (typeof viewState.isStale === "function" && viewState.isStale());

    /** @type {AppBaseDisplayCallbacks} */
    const guardedCallbacks = {
        ...callbacks,
        onInlineFocusOut: (editorRoot, event, commitAction) => {
            if (isRenderStale()) {
                return;
            }
            callbacks.onInlineFocusOut(editorRoot, event, commitAction);
        },
    };

    if (headerMetaContainer !== null) {
        headerMetaContainer.hidden = true;
        headerMetaContainer.replaceChildren();
    }

    let focusTarget = renderInlineTitle(
        documentObject,
        containers.titleContainer,
        currentDetail,
        currentDraftTitle,
        currentEditingTarget,
        currentReadOnly,
        guardedCallbacks,
        viewState.globalObject ?? null
    );

    renderValidationBanner(documentObject, containers.validationContainer ?? null, currentDetail);

    /** @type {Array<{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext }>} */
    const mountedHandles = [];
    /** @type {Array<Promise<void>>} */
    const pendingMounts = [];
    let currentHeadingNumberMap = computeHeadingNumbers(currentEntity.blocks);
    let currentFixedPolicy = computeFixedBlockPolicy(currentEntity);
    let currentAllowedBlockRules = !currentReadOnly
        ? findBlockRulesForEntityNode(viewState.activeSchema, currentEntity)
        : [];
    let currentDiagnosticsByBlockId = groupDiagnosticsByBlockId(
        currentDetail.validation?.diagnostics,
        currentEntity.id
    );

    const registerFocusTarget = (element) => {
        if (focusTarget === null && element) {
            focusTarget = element;
        }
    };

    const disposeSlotHandle = (slotEntry) => {
        if (slotEntry.handleEntry === null) {
            return;
        }
        const entryToDispose = slotEntry.handleEntry;
        slotEntry.handleEntry = null;
        const handleIndex = mountedHandles.indexOf(entryToDispose);
        if (handleIndex !== -1) {
            mountedHandles.splice(handleIndex, 1);
        }
        entryToDispose.handle.dispose();
    };

    const mountIntoSlot = (slotEntry, block, blockIndex, targetRegisterFocus) => {
        slotEntry.mountSeq += 1;
        const expectedMountSeq = slotEntry.mountSeq;
        slotEntry.block = block;
        slotEntry.blockIndex = blockIndex;
        slotEntry.renderedBlock = cloneNomAst(block);
        slotEntry.controller = null;
        disposeSlotHandle(slotEntry);

        const isSlotStale = () => isRenderStale() || slotEntry.mountSeq !== expectedMountSeq;
        return mountDisplayBlockCard({
            activeEntity: currentEntity,
            activeFile: currentFile,
            allowedBlockRules: currentAllowedBlockRules,
            block,
            blockIndex,
            callbacks: guardedCallbacks,
            detail: currentDetail,
            diagnosticsByBlockId: currentDiagnosticsByBlockId,
            documentObject,
            editingTarget: currentEditingTarget,
            entities: currentEntities,
            entityLookup: currentEntityLookup,
            fixedPolicy: currentFixedPolicy,
            getCurrentTheme: () => currentTheme,
            headingNumberMap: currentHeadingNumberMap,
            highlightedBlockId: currentHighlightedBlockId,
            isRenderStale: isSlotStale,
            mountedHandles,
            onMountHandle: (entry) => {
                if (isSlotStale()) {
                    const idx = mountedHandles.indexOf(entry);
                    if (idx !== -1) {
                        mountedHandles.splice(idx, 1);
                    }
                    entry.handle.dispose();
                    return;
                }
                slotEntry.handleEntry = entry;
            },
            readOnly: currentReadOnly,
            registerEditingBlockRerender: (handler) => {
                if (!isSlotStale()) {
                    activeBlockRerender = handler;
                }
            },
            registerFocusTarget: targetRegisterFocus,
            registerMountedBlock: (controller) => {
                if (!isSlotStale()) {
                    slotEntry.controller = controller;
                }
            },
            slotContainer: slotEntry.slotContainer,
            viewState,
        });
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeBlockRerender = null;
        entityHandleEntry = null;
        mountedSlotsById.clear();
        for (const entry of mountedHandles) {
            entry.handle.dispose();
        }
        mountedHandles.length = 0;
        if (headerMetaContainer !== null) {
            headerMetaContainer.hidden = true;
            headerMetaContainer.replaceChildren();
        }
    };

    const rerenderEditingBlock = (nextFocusHint = null) => {
        if (isRenderStale() || typeof activeBlockRerender !== "function") {
            return { focusTarget: null, handled: false };
        }
        return activeBlockRerender(nextFocusHint);
    };

    const applyInPlaceDisplayTransition = (transitionOptions = {}) => {
        /** @type {DisplayInPlaceTransitionResult} */
        const unhandled = { focusTarget: null, handled: false, ready: null };
        if (
            isRenderStale() ||
            !initialMountSettled ||
            entityHandleEntry === null ||
            entityHandleEntry.handle.pluginId !== "app-docs" ||
            headerMetaContainer === null
        ) {
            return unhandled;
        }
        const nextReadOnly =
            transitionOptions.readOnly !== undefined
                ? Boolean(transitionOptions.readOnly)
                : currentReadOnly;
        if (nextReadOnly !== currentReadOnly) {
            return unhandled;
        }
        const nextDetail = transitionOptions.detail ?? currentDetail;
        const nextFile = transitionOptions.draftFile ?? nextDetail.file ?? currentFile;
        const nextEntity = nextFile?.entity ?? null;
        const mountedBlocksInOrder = Array.from(mountedSlotsById.values()).map(
            (slot) => slot.renderedBlock
        );
        if (
            nextEntity === null ||
            nextEntity.id !== currentEntity.id ||
            nextEntity.directive !== currentEntity.directive ||
            getEntityFixedMode(nextEntity) !== renderedEntityFixedMode ||
            !hasMatchingBlockOrder(mountedBlocksInOrder, nextEntity.blocks)
        ) {
            return unhandled;
        }
        const nextBlocks = Array.isArray(nextEntity.blocks) ? nextEntity.blocks : [];
        for (let index = 0; index < nextBlocks.length; index += 1) {
            const existingSlot = mountedSlotsById.get(nextBlocks[index].id);
            const slotAttached =
                existingSlot !== undefined &&
                existingSlot.slotContainer !== null &&
                existingSlot.slotContainer.parentNode !== null &&
                (typeof containers.blocksContainer.contains !== "function" ||
                    containers.blocksContainer.contains(existingSlot.slotContainer));
            if (!slotAttached) {
                return unhandled;
            }
        }
        const fieldCheck = inspectEntityFieldsTransition(
            nextEntity.directive,
            renderedEntityFields,
            nextEntity.fields
        );
        if (!fieldCheck.canUpdate) {
            return unhandled;
        }

        const prevDetail = currentDetail;
        const prevEditingTarget = currentEditingTarget;
        const prevDraftTitle = currentDraftTitle;
        const prevHighlightedBlockId = currentHighlightedBlockId;
        const prevHeadingNumberMap = currentHeadingNumberMap;
        const prevDiagnosticsByBlockId = currentDiagnosticsByBlockId;

        const nextEditingTarget = currentReadOnly
            ? null
            : transitionOptions.editingTarget !== undefined
              ? transitionOptions.editingTarget
              : currentEditingTarget;
        const nextDraftTitle =
            transitionOptions.draftTitle !== undefined
                ? transitionOptions.draftTitle
                : currentDraftTitle;
        const nextHighlightedBlockId =
            transitionOptions.highlightedBlockId !== undefined
                ? transitionOptions.highlightedBlockId
                : currentHighlightedBlockId;
        const nextEntityLookup = transitionOptions.entityLookup ?? currentEntityLookup;
        const nextCatalogRevision =
            typeof transitionOptions.catalogRevision === "number"
                ? transitionOptions.catalogRevision
                : currentCatalogRevision;
        const nextEntities =
            nextEntityLookup === currentEntityLookup &&
            nextCatalogRevision === currentCatalogRevision &&
            nextEntityLookup.size === currentEntities.length
                ? currentEntities
                : resolveEntitiesSnapshot(nextEntityLookup, nextCatalogRevision);
        const nextHeadingNumberMap = computeHeadingNumbers(nextBlocks);
        const nextDiagnosticsByBlockId = groupDiagnosticsByBlockId(
            nextDetail.validation?.diagnostics,
            nextEntity.id
        );

        /** @type {Set<string>} */
        const dirtyBlockIds = new Set();
        const prevBlockTargetId = resolveInlineTargetBlockId(prevEditingTarget, mountedBlocksInOrder);
        const nextBlockTargetId = resolveInlineTargetBlockId(nextEditingTarget, nextBlocks);
        if (prevBlockTargetId !== null) {
            dirtyBlockIds.add(prevBlockTargetId);
        }
        if (nextBlockTargetId !== null) {
            dirtyBlockIds.add(nextBlockTargetId);
        }
        for (let index = 0; index < nextBlocks.length; index += 1) {
            const blockId = nextBlocks[index].id;
            if (dirtyBlockIds.has(blockId)) {
                continue;
            }
            const slotEntry = mountedSlotsById.get(blockId);
            if (
                !slotEntry ||
                !blocksEqualShallowContent(slotEntry.renderedBlock, nextBlocks[index]) ||
                (prevHeadingNumberMap.get(blockId) ?? null) !==
                    (nextHeadingNumberMap.get(blockId) ?? null) ||
                !blockDiagnosticsEqual(
                    prevDiagnosticsByBlockId.get(blockId),
                    nextDiagnosticsByBlockId.get(blockId)
                )
            ) {
                dirtyBlockIds.add(blockId);
            }
        }

        currentDetail = nextDetail;
        currentFile = nextFile;
        currentEntity = nextEntity;
        renderedEntityFields = cloneNomAst(
            Array.isArray(nextEntity.fields) ? nextEntity.fields : []
        );
        renderedEntityFixedMode = getEntityFixedMode(nextEntity);
        currentEditingTarget = nextEditingTarget;
        currentDraftTitle = nextDraftTitle;
        currentHighlightedBlockId = nextHighlightedBlockId;
        currentEntityLookup = nextEntityLookup;
        currentCatalogRevision = nextCatalogRevision;
        currentEntities = nextEntities;
        currentHeadingNumberMap = nextHeadingNumberMap;
        currentFixedPolicy = computeFixedBlockPolicy(nextEntity);
        currentAllowedBlockRules = !currentReadOnly
            ? findBlockRulesForEntityNode(viewState.activeSchema, nextEntity)
            : [];
        currentDiagnosticsByBlockId = nextDiagnosticsByBlockId;

        if (
            prevEditingTarget?.kind === "block" &&
            (nextEditingTarget?.kind !== "block" ||
                prevEditingTarget.blockId !== nextEditingTarget.blockId ||
                (prevBlockTargetId !== null && dirtyBlockIds.has(prevBlockTargetId)))
        ) {
            activeBlockRerender = null;
        }

        /** @type {HTMLElement | null} */
        let transitionFocusTarget = null;
        const scopedRegisterFocusTarget = (element) => {
            if (transitionFocusTarget === null && element) {
                transitionFocusTarget = element;
            }
        };

        const titleStateChanged =
            (prevEditingTarget?.kind === "title") !== (nextEditingTarget?.kind === "title") ||
            prevDetail.title !== nextDetail.title ||
            prevDetail.relativePath !== nextDetail.relativePath ||
            (nextEditingTarget?.kind === "title" && prevDraftTitle !== nextDraftTitle);
        if (titleStateChanged) {
            const titleFocus = renderInlineTitle(
                documentObject,
                containers.titleContainer,
                currentDetail,
                currentDraftTitle,
                currentEditingTarget,
                currentReadOnly,
                guardedCallbacks,
                viewState.globalObject ?? null
            );
            scopedRegisterFocusTarget(titleFocus);
        }

        if (
            prevDetail.validation !== nextDetail.validation ||
            prevDetail.rulesetErrors !== nextDetail.rulesetErrors
        ) {
            renderValidationBanner(
                documentObject,
                containers.validationContainer ?? null,
                currentDetail
            );
        }

        const headerMetaTargetChanged =
            prevEditingTarget?.kind === "tags" ||
            nextEditingTarget?.kind === "tags" ||
            prevEditingTarget?.kind === "aliases" ||
            nextEditingTarget?.kind === "aliases";
        const nextEntityEditingTarget =
            currentEditingTarget && currentEditingTarget.kind !== "insert_block"
                ? {
                      blockId: currentEditingTarget.blockId ?? null,
                      focusHint: currentEditingTarget.focusHint ?? null,
                      kind: currentEditingTarget.kind,
                  }
                : null;
        if (fieldCheck.headerChanged || headerMetaTargetChanged) {
            entityHandleEntry.nomContext = {
                ...entityHandleEntry.nomContext,
                detail: currentDetail,
                diagnostics: currentDetail.validation?.diagnostics ?? [],
                editingTarget: nextEntityEditingTarget,
                entities: currentEntities,
                entityLookup: currentEntityLookup,
                file: currentFile,
                onRegisterFocusTarget: scopedRegisterFocusTarget,
                preserveMountedBlocks: true,
                readOnly: currentReadOnly,
                theme: currentTheme,
            };
            try {
                entityHandleEntry.handle.update?.(entityHandleEntry.nomContext);
            } finally {
                entityHandleEntry.nomContext = {
                    ...entityHandleEntry.nomContext,
                    onRegisterFocusTarget: registerFocusTarget,
                };
            }
        } else {
            entityHandleEntry.nomContext = {
                ...entityHandleEntry.nomContext,
                detail: currentDetail,
                diagnostics: currentDetail.validation?.diagnostics ?? [],
                editingTarget: nextEntityEditingTarget,
                entities: currentEntities,
                entityLookup: currentEntityLookup,
                file: currentFile,
                preserveMountedBlocks: true,
                readOnly: currentReadOnly,
                theme: currentTheme,
            };
        }

        if (prevHighlightedBlockId !== currentHighlightedBlockId) {
            for (const candidateId of [prevHighlightedBlockId, currentHighlightedBlockId]) {
                if (typeof candidateId !== "string" || dirtyBlockIds.has(candidateId)) {
                    continue;
                }
                const slot = mountedSlotsById.get(candidateId);
                const card = slot?.slotContainer?.querySelector?.(".block-card") ?? null;
                card?.classList?.toggle(
                    "block-card-highlighted",
                    candidateId === currentHighlightedBlockId
                );
            }
        }

        /** @type {Array<Promise<void>>} */
        const slotMountPromises = [];
        for (let index = 0; index < nextBlocks.length; index += 1) {
            const block = nextBlocks[index];
            const slotEntry = mountedSlotsById.get(block.id);
            if (!slotEntry) {
                continue;
            }
            if (!dirtyBlockIds.has(block.id)) {
                slotEntry.block = block;
                slotEntry.blockIndex = index;
                continue;
            }
            slotMountPromises.push(
                mountIntoSlot(slotEntry, block, index, scopedRegisterFocusTarget)
            );
        }

        const ready = awaitAllMounts(slotMountPromises).then(() => {
            if (!isRenderStale()) {
                for (const blockId of dirtyBlockIds) {
                    const slotContainer = mountedSlotsById.get(blockId)?.slotContainer ?? null;
                    if (slotContainer !== null) {
                        syncAutoSizeTextareas(slotContainer);
                    }
                }
            }
            return transitionFocusTarget;
        });

        return {
            focusTarget: transitionFocusTarget,
            handled: true,
            ready,
        };
    };

    const patchBlocks = (patchOptions = {}) => applyInPlaceDisplayTransition(patchOptions);

    const setInlineTarget = (nextEditingTarget, targetOptions = {}) =>
        applyInPlaceDisplayTransition({
            ...targetOptions,
            editingTarget: nextEditingTarget,
        });

    const updateReadOnly = (nextReadOnly, updateOptions = {}) => {
        const resolvedReadOnly = Boolean(nextReadOnly);
        if (
            isRenderStale() ||
            !initialMountSettled ||
            currentEditingTarget !== null ||
            entityHandleEntry === null ||
            entityHandleEntry.handle.pluginId !== "app-docs" ||
            headerMetaContainer === null
        ) {
            return false;
        }
        const nextDetail = updateOptions.detail ?? currentDetail;
        const nextFile = updateOptions.draftFile ?? currentFile;
        const nextEntity = nextFile?.entity ?? null;
        if (
            nextEntity === null ||
            nextEntity.id !== currentEntity.id ||
            nextEntity.directive !== currentEntity.directive ||
            getEntityFixedMode(nextEntity) !== getEntityFixedMode(currentEntity) ||
            !hasMatchingBlockOrder(currentEntity.blocks, nextEntity.blocks)
        ) {
            return false;
        }
        if (resolvedReadOnly === currentReadOnly) {
            return true;
        }
        currentReadOnly = resolvedReadOnly;
        currentDetail = nextDetail;
        currentFile = nextFile;
        currentEntity = nextEntity;
        currentHighlightedBlockId = updateOptions.highlightedBlockId ?? null;
        currentAllowedBlockRules = !currentReadOnly
            ? findBlockRulesForEntityNode(viewState.activeSchema, nextEntity)
            : [];
        renderInlineTitle(
            documentObject,
            containers.titleContainer,
            nextDetail,
            null,
            null,
            currentReadOnly,
            guardedCallbacks,
            viewState.globalObject ?? null
        );
        entityHandleEntry.nomContext = {
            ...entityHandleEntry.nomContext,
            detail: nextDetail,
            editingTarget: null,
            file: nextFile,
            preserveMountedBlocks: true,
            readOnly: currentReadOnly,
            theme: currentTheme,
        };
        entityHandleEntry.handle.update?.(entityHandleEntry.nomContext);
        for (const slotEntry of mountedSlotsById.values()) {
            slotEntry.controller?.setReadOnly(
                currentReadOnly,
                currentAllowedBlockRules,
                currentHighlightedBlockId
            );
        }
        return true;
    };

    const trimMemory = () => {
        if (disposed) {
            return;
        }
        /** @type {Set<unknown>} */
        const trimmedTargets = new Set();
        for (const entry of [...mountedHandles]) {
            const handle = /** @type {MountedNomPluginViewHandle & { trimMemory?: () => void }} */ (
                entry.handle
            );
            if (typeof handle?.trimMemory === "function" && !trimmedTargets.has(handle)) {
                trimmedTargets.add(handle);
                try {
                    handle.trimMemory();
                } catch {
                    // Isolate mounted custom handler trim failures.
                }
            }
            const element = /** @type {(HTMLElement & { trimMemory?: () => void }) | null} */ (
                handle?.element ?? null
            );
            if (
                element !== null &&
                typeof element.trimMemory === "function" &&
                !trimmedTargets.has(element)
            ) {
                trimmedTargets.add(element);
                try {
                    element.trimMemory();
                } catch {
                    // Isolate mounted custom element trim failures.
                }
            }
        }
    };

    const updateTheme = (nextTheme) => {
        if (
            disposed ||
            typeof nextTheme !== "string" ||
            nextTheme.length === 0 ||
            nextTheme === currentTheme
        ) {
            return;
        }
        currentTheme = nextTheme;
        for (const entry of [...mountedHandles]) {
            entry.nomContext = {
                ...entry.nomContext,
                theme: nextTheme,
            };
            entry.handle.update?.(entry.nomContext);
        }
    };

    const mountBlock = (slotContainer, block, blockIndex) => {
        /** @type {MountedBlockSlotEntry} */
        const slotEntry = {
            block,
            blockId: block.id,
            blockIndex,
            controller: null,
            handleEntry: null,
            mountSeq: 0,
            renderedBlock: null,
            slotContainer,
        };
        mountedSlotsById.set(block.id, slotEntry);
        const mountTask = mountIntoSlot(slotEntry, block, blockIndex, registerFocusTarget);
        pendingMounts.push(mountTask);
        return mountTask.then(() => null);
    };

    const entityRule = findEntityRule(viewState.activeSchema, currentEntity.directive);
    const entityEditingTarget =
        currentEditingTarget && currentEditingTarget.kind !== "insert_block"
            ? {
                  blockId: currentEditingTarget.blockId ?? null,
                  focusHint: currentEditingTarget.focusHint ?? null,
                  kind: currentEditingTarget.kind,
              }
            : null;
    /** @type {NomHandlerViewContext} */
    const entityNomContext = {
        activeSchema: viewState.activeSchema ?? null,
        createIcon: viewState.createIcon ?? null,
        detail: currentDetail,
        diagnostics: currentDetail.validation?.diagnostics ?? [],
        editingTarget: entityEditingTarget,
        entities: currentEntities,
        entityLookup: currentEntityLookup,
        entityRule,
        file: currentFile,
        globalObject: viewState.globalObject ?? null,
        headerMetaContainer,
        mountBlock,
        onCancelInline: callbacks.onCancelInline,
        onCommitInlineAliases: callbacks.onCommitInlineAliases,
        onCommitInlineTags: callbacks.onCommitInlineTags,
        onCopyText: callbacks.onCopyText,
        onCreateFromTemplate: callbacks.onCreateFromTemplate,
        onDirtyChange: guardedCallbacks.onDirtyChange,
        onInlineFocusOut: guardedCallbacks.onInlineFocusOut,
        onInputFile: callbacks.onInputFile,
        onMutateFile: callbacks.onMutateFile,
        onNavigateEntity: callbacks.onNavigateLink,
        onOpenExternalLink: callbacks.onOpenExternalLink,
        onQuickRemoveAlias: callbacks.onQuickRemoveAlias,
        onQuickRemoveTag: callbacks.onQuickRemoveTag,
        onRegisterFocusTarget: registerFocusTarget,
        onRerender: callbacks.onRerender,
        onSelectTag: callbacks.onSelectTag,
        onShowBacklinks: callbacks.onShowBacklinks,
        onStartInlineAliases: callbacks.onStartInlineAliases,
        onStartInlineTags: callbacks.onStartInlineTags,
        readOnly: currentReadOnly,
        registerInlineField: callbacks.registerInlineField,
        theme: viewState.theme ?? "dark",
        ui: viewState.ui ?? null,
        vaultEpoch: viewState.vaultEpoch ?? null,
    };

    const renderGenericEntityFallback = () => {
        const inactiveHandler =
            entityRule === null
                ? viewState.nomViews?.resolveInactiveEntityHandler?.(currentEntity.directive) ?? null
                : null;
        renderGenericEntityView(containers.blocksContainer, {
            ...entityNomContext,
            inactiveHandler,
            onOpenPluginSettings: viewState.onOpenPluginSettings ?? null,
        });
    };

    const hasEntityHandler = Boolean(
        viewState.nomViews?.resolveEntityHandler?.(currentEntity.directive)
    );
    if (hasEntityHandler && typeof viewState.nomViews?.mountEntityView === "function") {
        const entityMountPromise = viewState.nomViews
            .mountEntityView(containers.blocksContainer, currentEntity.directive, entityNomContext, {
                isCurrentEpoch: () => !isRenderStale(),
            })
            .then((handle) => {
                if (isRenderStale()) {
                    handle?.dispose();
                    return;
                }
                if (handle !== null) {
                    const entry = { handle, nomContext: entityNomContext };
                    entityHandleEntry = entry;
                    mountedHandles.push(entry);
                    if (currentTheme !== entityNomContext.theme) {
                        entry.nomContext = { ...entry.nomContext, theme: currentTheme };
                        handle.update?.(entry.nomContext);
                    }
                    return;
                }
                renderGenericEntityFallback();
            });
        pendingMounts.push(entityMountPromise);
    } else {
        renderGenericEntityFallback();
    }

    const ready = awaitAllMounts(pendingMounts).then(() => {
        if (!isRenderStale()) {
            initialMountSettled = true;
            syncAutoSizeTextareas(containers.blocksContainer);
        }
        return focusTarget;
    });

    return {
        dispose,
        focusTarget,
        patchBlocks,
        ready,
        rerenderEditingBlock,
        setInlineTarget,
        trimMemory,
        updateReadOnly,
        updateTheme,
    };
}

/**
 * Awaits all dynamically spawned mount promises including nested block mounts appended during entity mount.
 * @param {Array<Promise<void>>} pendingMounts Mutable queue of active mount promises.
 * @returns {Promise<void>}
 */
async function awaitAllMounts(pendingMounts) {
    let cursor = 0;
    while (cursor < pendingMounts.length) {
        const batch = pendingMounts.slice(cursor);
        cursor = pendingMounts.length;
        await Promise.all(batch);
    }
}

/**
 * Returns true when two per-block diagnostic arrays contain identical diagnostic records.
 * @param {Array<ValidationDiagnostic> | undefined} left First diagnostic list.
 * @param {Array<ValidationDiagnostic> | undefined} right Second diagnostic list.
 * @returns {boolean}
 */
function blockDiagnosticsEqual(left, right) {
    const leftLen = left?.length ?? 0;
    const rightLen = right?.length ?? 0;
    if (leftLen !== rightLen) {
        return false;
    }
    if (leftLen === 0 || left === right) {
        return true;
    }
    for (let index = 0; index < leftLen; index += 1) {
        if (
            left[index]?.code !== right[index]?.code ||
            left[index]?.address !== right[index]?.address ||
            left[index]?.message !== right[index]?.message ||
            left[index]?.severity !== right[index]?.severity
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Pre-groups entity validation diagnostics by Top-Level Block ID in a single `O(D)` pass.
 * Matches exact `<entityId>:<blockId>` and nested `<entityId>:<blockId>:<descendant>` addresses.
 * @param {Array<ValidationDiagnostic> | null | undefined} diagnostics Entity-level validation diagnostics.
 * @param {string} entityId Root entity identifier.
 * @returns {Map<string, Array<ValidationDiagnostic>>}
 */
function groupDiagnosticsByBlockId(diagnostics, entityId) {
    /** @type {Map<string, Array<ValidationDiagnostic>>} */
    const byBlockId = new Map();
    if (!Array.isArray(diagnostics) || diagnostics.length === 0 || typeof entityId !== "string") {
        return byBlockId;
    }
    const entityPrefix = `${entityId}:`;
    const prefixLength = entityPrefix.length;
    for (const diagnostic of diagnostics) {
        const address = diagnostic?.address;
        if (typeof address !== "string" || !address.startsWith(entityPrefix)) {
            continue;
        }
        const nextColon = address.indexOf(":", prefixLength);
        const blockId =
            nextColon === -1 ? address.slice(prefixLength) : address.slice(prefixLength, nextColon);
        if (blockId.length === 0) {
            continue;
        }
        let list = byBlockId.get(blockId);
        if (!list) {
            list = [];
            byBlockId.set(blockId, list);
        }
        list.push(diagnostic);
    }
    return byBlockId;
}

/**
 * Returns true when `previousBlocks` and `nextBlocks` contain the exact same ordered block IDs,
 * directives, and `fixed` attributes.
 * @param {Array<NomBlock> | null | undefined} previousBlocks Mounted block list.
 * @param {Array<NomBlock> | null | undefined} nextBlocks Incoming block list.
 * @returns {boolean}
 */
function hasMatchingBlockOrder(previousBlocks, nextBlocks) {
    const left = Array.isArray(previousBlocks) ? previousBlocks : [];
    const right = Array.isArray(nextBlocks) ? nextBlocks : [];
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (
            left[index]?.id !== right[index]?.id ||
            left[index]?.directive !== right[index]?.directive ||
            getBlockFixedMode(left[index]) !== getBlockFixedMode(right[index])
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Classifies whether entity-level `fields` differences can be refreshed in place via
 * `preserveMountedBlocks` (known header/tags/aliases/template fields only) or require full rebuild.
 * @param {string} entityDirective Entity directive (`"document"`, `"template"`, etc.).
 * @param {Array<NomField> | null | undefined} prevFields Previous direct fields.
 * @param {Array<NomField> | null | undefined} nextFields Incoming direct fields.
 * @returns {{ canUpdate: boolean, headerChanged: boolean }}
 */
function inspectEntityFieldsTransition(entityDirective, prevFields, nextFields) {
    const left = Array.isArray(prevFields) ? prevFields : [];
    const right = Array.isArray(nextFields) ? nextFields : [];
    if (nomAstEqual(left, right)) {
        return { canUpdate: true, headerChanged: false };
    }
    const knownSet =
        entityDirective === "document"
            ? DOCUMENT_KNOWN_FIELDS
            : entityDirective === "template"
              ? TEMPLATE_KNOWN_FIELDS
              : null;
    if (knownSet === null) {
        return { canUpdate: false, headerChanged: true };
    }
    const prevUnknown = left.filter((field) => !knownSet.has(field?.name));
    const nextUnknown = right.filter((field) => !knownSet.has(field?.name));
    return {
        canUpdate: nomAstEqual(prevUnknown, nextUnknown),
        headerChanged: true,
    };
}

/**
 * Returns a cached `Array<EntitySummary>` snapshot for `entityLookup` when `catalogRevision`
 * has not advanced, avoiding redundant `Array.from(entityLookup.values())` copies across renders.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @param {number | null} catalogRevision Monotonic catalog revision, or `null` when untracked.
 * @returns {Array<EntitySummary>}
 */
function resolveEntitiesSnapshot(entityLookup, catalogRevision) {
    if (catalogRevision !== null) {
        const cached = CACHED_ENTITIES_BY_LOOKUP.get(entityLookup);
        if (
            cached !== undefined &&
            cached.revision === catalogRevision &&
            cached.size === entityLookup.size
        ) {
            return cached.entities;
        }
        const entities = Array.from(entityLookup.values());
        CACHED_ENTITIES_BY_LOOKUP.set(entityLookup, {
            entities,
            revision: catalogRevision,
            size: entityLookup.size,
        });
        return entities;
    }
    return Array.from(entityLookup.values());
}

/**
 * Resolves the single block ID targeted by an inline block editor or inline block-insert picker.
 * @param {AppBaseInlineTarget | null | undefined} target Active inline target.
 * @param {Array<NomBlock>} blocks Ordered Top-Level Blocks.
 * @returns {string | null}
 */
function resolveInlineTargetBlockId(target, blocks) {
    if (!target) {
        return null;
    }
    if (target.kind === "block" && typeof target.blockId === "string" && target.blockId.length > 0) {
        return target.blockId;
    }
    if (target.kind === "insert_block") {
        if (typeof target.anchorBlockId === "string" && target.anchorBlockId.length > 0) {
            return target.anchorBlockId;
        }
        if (
            Number.isSafeInteger(target.insertAfterIndex) &&
            target.insertAfterIndex >= 0 &&
            target.insertAfterIndex < blocks.length
        ) {
            return blocks[target.insertAfterIndex]?.id ?? null;
        }
    }
    return null;
}
