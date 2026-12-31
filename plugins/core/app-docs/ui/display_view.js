// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Entity-blind Display and Edit mode frame for `.nom` entities.
 * Delegates entity and Top-Level Block rendering to `STRAT-PLUGIN 0.4.0` Web Components via
 * `shell.nomViews`, falling back cleanly to `schema_form_view.js` for ruleset-only or unknown entities.
 */

import { mountDisplayBlockCard } from "./display_block_frame.js";
import { renderInlineTitle, renderValidationBanner } from "./display_header_view.js";
import { computeHeadingNumbers } from "./editor_model.js";
import {
    computeFixedBlockPolicy,
    getBlockFixedMode,
    getEntityFixedMode,
} from "./fixed_blocks_model.js";
import { findBlockRulesForEntityNode, findEntityRule } from "./nom_ast_helpers.js";
import { renderGenericEntityView } from "./schema_form_view.js";
import { syncAutoSizeTextareas } from "./views.js";

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 * @typedef {import("./workspace_model.js").AppBaseInlineTarget} AppBaseInlineTarget
 */

/**
 * Renders the entity title, optional Layer 2 validation banner, entity view, and Top-Level Block
 * stack via `shell.nomViews` (with generic `ActiveSchema` fallback).
 * @param {{ blocksContainer: HTMLElement, headerMetaContainer?: HTMLElement | null, titleContainer: HTMLElement, validationContainer?: HTMLElement | null }} containers Display DOM targets.
 * @param {EntityDetail} detail Persisted `.nom` entity detail payload from core.
 * @param {NomFile} draftFile Mutable working draft `.nom` file AST.
 * @param {{ activeSchema?: ActiveSchema | null, createIcon?: ShellPluginApi["createIcon"] | null, draftTitle?: string | null, editingTarget: AppBaseInlineTarget | null, globalObject?: StratomiconGlobalObject | null, highlightedBlockId: string | null, isStale?: () => boolean, nomViews?: Readonly<ShellNomViewsApi> | null, onOpenPluginSettings?: (() => void) | null, readOnly?: boolean, theme?: string, vaultEpoch?: number | null }} viewState Active display UI state.
 * @param {Map<string, EntitySummary>} entityLookup Indexed entity lookup map.
 * @param {AppBaseDisplayCallbacks} callbacks Interactive inline-edit and persistence callbacks.
 * @returns {{ dispose: () => void, focusTarget: HTMLElement | null, ready: Promise<HTMLElement | null>, rerenderEditingBlock: (nextFocusHint?: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean }, trimMemory: () => void, updateReadOnly: (nextReadOnly: boolean, updateOptions?: { detail?: EntityDetail, draftFile?: NomFile, highlightedBlockId?: string | null }) => boolean, updateTheme: (nextTheme: string) => void }}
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
    const readOnly = Boolean(viewState.readOnly);
    const editingTarget = readOnly ? null : viewState.editingTarget;
    const activeFile = draftFile ?? detail.file;
    const activeEntity = activeFile.entity;
    const hadInlineTarget = editingTarget !== null;
    let currentReadOnly = readOnly;
    let currentTheme = viewState.theme ?? "dark";
    let disposed = false;
    let initialMountSettled = false;
    /** @type {((nextFocusHint: { entryIndex?: number, field?: string } | null) => { focusTarget: HTMLElement | null, handled: boolean }) | null} */
    let activeBlockRerender = null;
    /** @type {{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext } | null} */
    let entityHandleEntry = null;
    /** @type {Array<{ setReadOnly: (nextReadOnly: boolean, nextAllowedBlockRules: Array<BlockRule>, nextHighlightedBlockId: string | null) => void }>} */
    const mountedBlocks = [];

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
        detail,
        viewState.draftTitle ?? null,
        editingTarget,
        readOnly,
        guardedCallbacks,
        viewState.globalObject ?? null
    );

    renderValidationBanner(documentObject, containers.validationContainer ?? null, detail);

    /** @type {Array<{ handle: MountedNomPluginViewHandle, nomContext: NomHandlerViewContext }>} */
    const mountedHandles = [];
    /** @type {Array<Promise<void>>} */
    const pendingMounts = [];
    const headingNumberMap = computeHeadingNumbers(activeEntity.blocks);
    const fixedPolicy = computeFixedBlockPolicy(activeEntity);
    const allowedBlockRules = !readOnly
        ? findBlockRulesForEntityNode(viewState.activeSchema, activeEntity)
        : [];
    const entities = Array.from(entityLookup.values());
    const diagnosticsByBlockId = groupDiagnosticsByBlockId(
        detail.validation?.diagnostics,
        activeEntity.id
    );

    const registerFocusTarget = (element) => {
        if (focusTarget === null && element) {
            focusTarget = element;
        }
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeBlockRerender = null;
        entityHandleEntry = null;
        mountedBlocks.length = 0;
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

    const updateReadOnly = (nextReadOnly, updateOptions = {}) => {
        const resolvedReadOnly = Boolean(nextReadOnly);
        if (
            isRenderStale() ||
            !initialMountSettled ||
            hadInlineTarget ||
            entityHandleEntry === null ||
            entityHandleEntry.handle.pluginId !== "app-docs" ||
            headerMetaContainer === null
        ) {
            return false;
        }
        const nextDetail = updateOptions.detail ?? detail;
        const nextFile = updateOptions.draftFile ?? activeFile;
        const nextEntity = nextFile?.entity ?? null;
        if (
            nextEntity === null ||
            nextEntity.id !== activeEntity.id ||
            nextEntity.directive !== activeEntity.directive ||
            getEntityFixedMode(nextEntity) !== getEntityFixedMode(activeEntity) ||
            !hasMatchingBlockOrder(activeEntity.blocks, nextEntity.blocks)
        ) {
            return false;
        }
        if (resolvedReadOnly === currentReadOnly) {
            return true;
        }
        currentReadOnly = resolvedReadOnly;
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
        const nextAllowedBlockRules = !currentReadOnly
            ? findBlockRulesForEntityNode(viewState.activeSchema, nextEntity)
            : [];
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
        const nextHighlightedBlockId = updateOptions.highlightedBlockId ?? null;
        for (const blockController of [...mountedBlocks]) {
            blockController.setReadOnly(
                currentReadOnly,
                nextAllowedBlockRules,
                nextHighlightedBlockId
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
        const mountTask = mountDisplayBlockCard({
            activeEntity,
            activeFile,
            allowedBlockRules,
            block,
            blockIndex,
            callbacks: guardedCallbacks,
            detail,
            diagnosticsByBlockId,
            documentObject,
            editingTarget,
            entities,
            entityLookup,
            fixedPolicy,
            getCurrentTheme: () => currentTheme,
            headingNumberMap,
            isRenderStale,
            mountedHandles,
            readOnly,
            registerEditingBlockRerender: (handler) => {
                activeBlockRerender = handler;
            },
            registerFocusTarget,
            registerMountedBlock: (controller) => {
                mountedBlocks.push(controller);
            },
            slotContainer,
            viewState,
        });
        pendingMounts.push(mountTask);
        return mountTask.then(() => null);
    };

    const entityRule = findEntityRule(viewState.activeSchema, activeEntity.directive);
    const entityEditingTarget =
        editingTarget && editingTarget.kind !== "insert_block"
            ? {
                  blockId: editingTarget.blockId ?? null,
                  focusHint: editingTarget.focusHint ?? null,
                  kind: editingTarget.kind,
              }
            : null;
    /** @type {NomHandlerViewContext} */
    const entityNomContext = {
        activeSchema: viewState.activeSchema ?? null,
        createIcon: viewState.createIcon ?? null,
        detail,
        diagnostics: detail.validation?.diagnostics ?? [],
        editingTarget: entityEditingTarget,
        entities,
        entityLookup,
        entityRule,
        file: activeFile,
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
        readOnly,
        registerInlineField: callbacks.registerInlineField,
        theme: viewState.theme ?? "dark",
        vaultEpoch: viewState.vaultEpoch ?? null,
    };

    const renderGenericEntityFallback = () => {
        const inactiveHandler =
            entityRule === null
                ? viewState.nomViews?.resolveInactiveEntityHandler?.(activeEntity.directive) ?? null
                : null;
        renderGenericEntityView(containers.blocksContainer, {
            ...entityNomContext,
            inactiveHandler,
            onOpenPluginSettings: viewState.onOpenPluginSettings ?? null,
        });
    };

    const hasEntityHandler = Boolean(
        viewState.nomViews?.resolveEntityHandler?.(activeEntity.directive)
    );
    if (hasEntityHandler && typeof viewState.nomViews?.mountEntityView === "function") {
        const entityMountPromise = viewState.nomViews
            .mountEntityView(containers.blocksContainer, activeEntity.directive, entityNomContext, {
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
        ready,
        rerenderEditingBlock,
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
 * Returns true when `previousBlocks` and `nextBlocks` contain the exact same ordered block IDs and directives.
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
