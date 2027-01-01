// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-mediated embedded child block mounting (`nom.mountChildBlock`) for `STRAT-RULESET`
 * `embed_blocks true` containers.
 *
 * Enforces bounded embed depth (`<= 1`), rejects self-embedding, strips `<modified_utc>` and pins
 * `kind: "sub_block"` on nested child mutations (`NOM-GRAM-001`), intercepts card chrome
 * registration to prevent double-bordered cards, and delegates active handlers through
 * `shell.nomViews.mountBlockView` so External plugins remain isolated inside
 * `<iframe sandbox="allow-scripts">`.
 */

import {
    hasSelectedText,
    inlineToDisplayText,
    renderInlineFragment,
} from "./inline.js";
import { findBlockRuleForEntityNode } from "./nom_ast_helpers.js";
import { renderGenericBlockView } from "./schema_form_view.js";

const MAX_NORMALIZE_CHILD_DEPTH = 8;

/**
 * @typedef {import("./workspace_model.js").AppBaseDisplayCallbacks} AppBaseDisplayCallbacks
 */

/**
 * Builds the host-mediated child block mount and resolver API exposed on a Top-Level Block's
 * `NomHandlerViewContext`.
 * @param {{
 *   activeEntity: NomEntity,
 *   activeFile: NomFile,
 *   callbacks: AppBaseDisplayCallbacks,
 *   detail: EntityDetail,
 *   documentObject: Document,
 *   entities: Array<EntitySummary>,
 *   entityLookup: Map<string, EntitySummary>,
 *   getCurrentTheme: () => string,
 *   isRenderStale: () => boolean,
 *   parentBlock: NomBlock,
 *   parentDiagnostics: ReadonlyArray<ValidationDiagnostic>,
 *   readOnly: boolean,
 *   viewState: Record<string, any>,
 * }} config Parent block host bindings.
 * @returns {{
 *   disposeAll: () => void,
 *   mountChildBlock: (
 *       container: HTMLElement,
 *       childBlock: NomBlock,
 *       options?: EmbeddedChildBlockMountOptions
 *   ) => Promise<MountedEmbeddedChildBlockHandle | null>,
 *   resolveChildBlockHandler: NonNullable<NomHandlerViewContext["resolveChildBlockHandler"]>,
 *   resolveInactiveChildBlockHandler: NonNullable<NomHandlerViewContext["resolveInactiveChildBlockHandler"]>,
 *   trimAll: () => void,
 *   updateThemeAll: (nextTheme: string) => void,
 * }}
 */
export function createEmbeddedChildBlockApi(config) {
    const {
        activeEntity,
        activeFile,
        callbacks,
        detail,
        documentObject,
        entities,
        entityLookup,
        getCurrentTheme,
        isRenderStale,
        parentBlock,
        parentDiagnostics,
        readOnly: initialParentReadOnly,
        viewState,
    } = config;

    let apiDisposed = false;
    /** @type {Set<MountedEmbeddedChildBlockHandle>} */
    const trackedHandles = new Set();

    const isAllowedChildDirective = (blockDirective) =>
        typeof blockDirective === "string" &&
        blockDirective.length > 0 &&
        blockDirective !== parentBlock.directive;

    const resolveChildBlockHandler = (blockDirective) => {
        if (apiDisposed || isRenderStale() || !isAllowedChildDirective(blockDirective)) {
            return null;
        }
        return viewState.nomViews?.resolveBlockHandler?.(activeEntity.directive, blockDirective) ?? null;
    };

    const resolveInactiveChildBlockHandler = (blockDirective) => {
        if (apiDisposed || isRenderStale() || !isAllowedChildDirective(blockDirective)) {
            return null;
        }
        return (
            viewState.nomViews?.resolveInactiveBlockHandler?.(
                activeEntity.directive,
                blockDirective
            ) ?? null
        );
    };

    const mountChildBlock = async (container, childBlock, options = {}) => {
        if (
            apiDisposed ||
            isRenderStale() ||
            !container ||
            typeof container.replaceChildren !== "function" ||
            !childBlock ||
            typeof childBlock.directive !== "string" ||
            !isAllowedChildDirective(childBlock.directive) ||
            typeof childBlock.id !== "string" ||
            childBlock.id.length === 0
        ) {
            return null;
        }

        const childDirective = childBlock.directive;
        const childId = childBlock.id;
        const childBlockRule = findBlockRuleForEntityNode(
            viewState.activeSchema,
            activeEntity,
            childDirective
        );
        const hasHandler =
            resolveChildBlockHandler(childDirective) !== null &&
            typeof viewState.nomViews?.mountBlockView === "function";
        const allowGenericFallback = options.fallbackGeneric !== false;
        if (!hasHandler && (childBlockRule === null || !allowGenericFallback)) {
            return null;
        }

        let childDisposed = false;
        let currentReadOnly =
            options.readOnly !== undefined ? Boolean(options.readOnly) : Boolean(initialParentReadOnly);
        let currentEditing = !currentReadOnly && Boolean(options.isEditing);
        let currentBlock = childBlock;
        let currentTheme = getCurrentTheme();
        let currentFocusHint = currentEditing ? (options.focusHint ?? null) : null;
        let currentDiagnostics = filterChildDiagnostics(
            parentDiagnostics,
            options.diagnosticsAddress ?? null,
            childId
        );

        const buildChildNomContext = () =>
            /** @type {NomHandlerViewContext} */ ({
                activeSchema: viewState.activeSchema ?? null,
                block: currentBlock,
                blockIndex: 0,
                blockRule: childBlockRule,
                createIcon: viewState.createIcon ?? null,
                detail,
                diagnostics: currentDiagnostics,
                embedded: true,
                entities,
                entityLookup,
                file: activeFile,
                focusHint: currentEditing ? currentFocusHint : null,
                globalObject: viewState.globalObject ?? null,
                hasSelectedText: () => hasSelectedText(documentObject, viewState.globalObject ?? null),
                headingNumberLabel: null,
                inlineToDisplayText: (input) => inlineToDisplayText(input, entityLookup),
                isEditing: currentEditing,
                onApplyFormat: callbacks.onApplyFormat,
                onCancelInline: () => {
                    if (!currentReadOnly && !childDisposed) {
                        options.onCancelInline?.();
                    }
                },
                onCommitInline: () => {
                    if (currentReadOnly || childDisposed) {
                        return false;
                    }
                    return options.onCommitInline?.();
                },
                onCopyText: callbacks.onCopyText,
                onDirtyChange: () => {
                    if (!currentReadOnly && !childDisposed) {
                        options.onDirtyChange?.();
                    }
                },
                onInputBlock: (updatedChild) => {
                    if (currentReadOnly || childDisposed) {
                        return;
                    }
                    const normalized = normalizeEmbeddedChildBlock(
                        updatedChild,
                        childDirective,
                        childId
                    );
                    if (normalized !== null) {
                        currentBlock = normalized;
                        options.onInputBlock?.(normalized);
                    }
                },
                onMutateBlock: (updatedChild) => {
                    if (currentReadOnly || childDisposed) {
                        return false;
                    }
                    const normalized = normalizeEmbeddedChildBlock(
                        updatedChild,
                        childDirective,
                        childId
                    );
                    if (normalized === null) {
                        return false;
                    }
                    currentBlock = normalized;
                    const result = options.onMutateBlock?.(normalized);
                    return result === undefined ? true : result;
                },
                onNavigateEntity: callbacks.onNavigateLink,
                onOpenExternalLink: callbacks.onOpenExternalLink,
                onRegisterCardChrome: () => {
                    // Suppress card chrome registration so embedded children never double-border parent cards.
                },
                onRegisterCommitMode: (mode) => {
                    if (!childDisposed) {
                        options.onRegisterCommitMode?.(mode);
                    }
                },
                onRegisterFocusTarget: (element) => {
                    if (!childDisposed) {
                        options.onRegisterFocusTarget?.(element);
                    }
                },
                onRegisterFormatHandler: (applyFormat) => {
                    if (!childDisposed) {
                        options.onRegisterFormatHandler?.(applyFormat);
                    }
                },
                onRerender: (nextFocusHint) => {
                    if (!childDisposed) {
                        options.onRerender?.(nextFocusHint ?? null);
                    }
                },
                onStartEdit: (focusHint) => {
                    if (!currentReadOnly && !childDisposed) {
                        options.onStartEdit?.(focusHint ?? null);
                    }
                },
                readOnly: currentReadOnly,
                registerInlineField: callbacks.registerInlineField,
                renderInline: (input) =>
                    renderInlineFragment(
                        documentObject,
                        input,
                        entityLookup,
                        callbacks.onNavigateLink,
                        {
                            globalObject: viewState.globalObject ?? null,
                            onOpenExternalLink: callbacks.onOpenExternalLink,
                        }
                    ),
                rerenderSeq: 0,
                theme: currentTheme,
                vaultEpoch: viewState.vaultEpoch ?? null,
            });

        const applyUpdatePatch = (patch) => {
            if (!patch || typeof patch !== "object") {
                return false;
            }
            let changed = false;
            if (patch.block && typeof patch.block === "object") {
                const normalized = normalizeEmbeddedChildBlock(
                    patch.block,
                    childDirective,
                    childId
                );
                if (normalized !== null) {
                    currentBlock = normalized;
                    changed = true;
                }
            }
            if (Array.isArray(patch.diagnostics)) {
                currentDiagnostics = patch.diagnostics;
                changed = true;
            }
            if (patch.readOnly !== undefined) {
                const nextReadOnly = Boolean(patch.readOnly);
                if (nextReadOnly !== currentReadOnly) {
                    currentReadOnly = nextReadOnly;
                    changed = true;
                }
            }
            if (patch.isEditing !== undefined) {
                const nextEditing = !currentReadOnly && Boolean(patch.isEditing);
                if (nextEditing !== currentEditing) {
                    currentEditing = nextEditing;
                    changed = true;
                }
            } else if (currentReadOnly && currentEditing) {
                currentEditing = false;
                changed = true;
            }
            if (patch.focusHint !== undefined && patch.focusHint !== currentFocusHint) {
                currentFocusHint = patch.focusHint ?? null;
                changed = true;
            }
            if (
                typeof patch.theme === "string" &&
                patch.theme.length > 0 &&
                patch.theme !== currentTheme
            ) {
                currentTheme = patch.theme;
                changed = true;
            }
            return changed;
        };

        if (hasHandler) {
            const initialContext = buildChildNomContext();
            const innerHandle = await viewState.nomViews.mountBlockView(
                container,
                activeEntity.directive,
                childDirective,
                initialContext,
                { isCurrentEpoch: () => !apiDisposed && !isRenderStale() && !childDisposed }
            );
            if (apiDisposed || isRenderStale() || childDisposed) {
                innerHandle?.dispose();
                return null;
            }
            if (innerHandle !== null) {
                /** @type {MountedEmbeddedChildBlockHandle} */
                const wrappedHandle = {
                    directive: childDirective,
                    dispose() {
                        if (childDisposed) {
                            return;
                        }
                        childDisposed = true;
                        trackedHandles.delete(wrappedHandle);
                        innerHandle.dispose();
                    },
                    get element() {
                        return innerHandle.element ?? null;
                    },
                    pluginId: innerHandle.pluginId ?? null,
                    tagName: innerHandle.tagName ?? null,
                    trimMemory() {
                        if (childDisposed) {
                            return;
                        }
                        if (typeof innerHandle.trimMemory === "function") {
                            innerHandle.trimMemory();
                        } else if (typeof innerHandle.element?.trimMemory === "function") {
                            try {
                                innerHandle.element.trimMemory();
                            } catch {
                                // Isolate embedded element trim failures.
                            }
                        }
                    },
                    update(patch) {
                        if (apiDisposed || isRenderStale() || childDisposed) {
                            return;
                        }
                        if (!applyUpdatePatch(patch)) {
                            return;
                        }
                        innerHandle.update?.(buildChildNomContext());
                    },
                };
                trackedHandles.add(wrappedHandle);
                const latestTheme = getCurrentTheme();
                if (latestTheme !== currentTheme) {
                    wrappedHandle.update({ theme: latestTheme });
                }
                return wrappedHandle;
            }
            if (childBlockRule === null || !allowGenericFallback) {
                return null;
            }
        }

        renderGenericBlockView(container, buildChildNomContext());
        /** @type {MountedEmbeddedChildBlockHandle} */
        const genericHandle = {
            directive: childDirective,
            dispose() {
                if (childDisposed) {
                    return;
                }
                childDisposed = true;
                trackedHandles.delete(genericHandle);
                container.replaceChildren();
            },
            element: container,
            pluginId: null,
            tagName: null,
            trimMemory() {},
            update(patch) {
                if (apiDisposed || isRenderStale() || childDisposed) {
                    return;
                }
                if (!applyUpdatePatch(patch)) {
                    return;
                }
                renderGenericBlockView(container, buildChildNomContext());
            },
        };
        trackedHandles.add(genericHandle);
        return genericHandle;
    };

    return {
        disposeAll() {
            if (apiDisposed) {
                return;
            }
            apiDisposed = true;
            for (const handle of [...trackedHandles]) {
                try {
                    handle.dispose();
                } catch {
                    // Isolate individual embedded child disposal failures.
                }
            }
            trackedHandles.clear();
        },
        mountChildBlock,
        resolveChildBlockHandler,
        resolveInactiveChildBlockHandler,
        trimAll() {
            if (apiDisposed) {
                return;
            }
            for (const handle of [...trackedHandles]) {
                try {
                    handle.trimMemory();
                } catch {
                    // Isolate individual embedded child trim failures.
                }
            }
        },
        updateThemeAll(nextTheme) {
            if (apiDisposed || typeof nextTheme !== "string" || nextTheme.length === 0) {
                return;
            }
            for (const handle of [...trackedHandles]) {
                try {
                    handle.update({ theme: nextTheme });
                } catch {
                    // Isolate individual embedded child theme update failures.
                }
            }
        },
    };
}

/**
 * Filters parent diagnostics to those matching an embedded child block's canonical address or ID.
 * @param {ReadonlyArray<ValidationDiagnostic>} diagnostics Parent block diagnostics.
 * @param {string | null} diagnosticsAddress Optional exact canonical `<entity>:<parent>:...:<child>` path.
 * @param {string} childId Child block ID.
 * @returns {Array<ValidationDiagnostic>}
 */
function filterChildDiagnostics(diagnostics, diagnosticsAddress, childId) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
        return [];
    }
    if (typeof diagnosticsAddress === "string" && diagnosticsAddress.length > 0) {
        const nestedPrefix = `${diagnosticsAddress}:`;
        return diagnostics.filter(
            (diagnostic) =>
                diagnostic.address === diagnosticsAddress ||
                diagnostic.address.startsWith(nestedPrefix)
        );
    }
    const suffix = `:${childId}`;
    const middle = `:${childId}:`;
    return diagnostics.filter(
        (diagnostic) =>
            diagnostic.address.endsWith(suffix) || diagnostic.address.includes(middle)
    );
}

/**
 * Pins `directive`, `id`, `kind: "sub_block"`, and `modified: null` recursively on mutated nested
 * child blocks so embedded handlers strictly satisfy `NOM-GRAM-001` depth >= 3 rules and cannot
 * smuggle forbidden prototype keys through `attributes`.
 * @param {unknown} candidateBlock Candidate updated block emitted by an embedded child handler.
 * @param {string} expectedDirective Pinned child block directive.
 * @param {string} expectedId Pinned child block ID.
 * @returns {(NomBlock & { kind: "sub_block" }) | null}
 */
function normalizeEmbeddedChildBlock(candidateBlock, expectedDirective, expectedId) {
    if (!candidateBlock || typeof candidateBlock !== "object") {
        return null;
    }
    const source = /** @type {NomBlock} */ (candidateBlock);
    /** @type {NomBlock & { kind: "sub_block" }} */
    const normalized = {
        children: sanitizeNestedMembers(source.children, 0),
        directive: expectedDirective,
        id: expectedId,
        kind: "sub_block",
        modified: null,
    };
    const safeAttributes = sanitizeBlockAttributes(source.attributes);
    if (safeAttributes !== null) {
        normalized.attributes = safeAttributes;
    }
    return normalized;
}

/**
 * Copies plain string header attributes while rejecting prototype-polluting keys.
 * @param {unknown} rawAttributes Candidate attributes object.
 * @returns {Record<string, string> | null}
 */
function sanitizeBlockAttributes(rawAttributes) {
    if (!rawAttributes || typeof rawAttributes !== "object" || Array.isArray(rawAttributes)) {
        return null;
    }
    /** @type {Record<string, string>} */
    const output = {};
    let count = 0;
    for (const [key, value] of Object.entries(rawAttributes)) {
        if (
            key === "__proto__" ||
            key === "constructor" ||
            key === "prototype" ||
            typeof value !== "string"
        ) {
            continue;
        }
        output[key] = value;
        count += 1;
    }
    return count > 0 ? output : null;
}

/**
 * Strips `<modified_utc>` from any nested `sub_block` descendants within `MAX_NORMALIZE_CHILD_DEPTH`.
 * @param {unknown} rawChildren Candidate block member list.
 * @param {number} depth Current recursion depth.
 * @returns {Array<NomBlockMember>}
 */
function sanitizeNestedMembers(rawChildren, depth) {
    if (!Array.isArray(rawChildren) || depth >= MAX_NORMALIZE_CHILD_DEPTH) {
        return [];
    }
    /** @type {Array<NomBlockMember>} */
    const output = [];
    for (const member of rawChildren) {
        if (!member || typeof member !== "object") {
            continue;
        }
        if (member.kind === "sub_block") {
            /** @type {NomBlock & { kind: "sub_block" }} */
            const cleanedSub = {
                children: sanitizeNestedMembers(member.children, depth + 1),
                directive: String(member.directive ?? ""),
                id: String(member.id ?? ""),
                kind: "sub_block",
                modified: null,
            };
            const safeAttributes = sanitizeBlockAttributes(member.attributes);
            if (safeAttributes !== null) {
                cleanedSub.attributes = safeAttributes;
            }
            output.push(cleanedSub);
        } else if (member.kind === "field") {
            output.push(member);
        }
    }
    return output;
}
