// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Lazy FTS5-backed Unlinked Mentions scanner and one-click OCC-safe link conversion controller
 * for the `app-docs` Backlinks Right drawer.
 */

import { applyEntityDetailCatalogDelta, commitCatalogDeltaUi } from "./catalog_store.js";
import { getPanesForDocument } from "./document_pane_sync.js";
import { DOCUMENT_STATES } from "./document_state_machine.js";
import {
    cloneNomFile,
    extractTitleFromRelativePath,
    validateDraftNomFile,
} from "./editor_model.js";
import { tryExecuteStructuredPatch } from "./entity_patch_diff.js";
import { isPaneDirty, refreshActiveEntityLinks } from "./external_conflict_sync.js";
import { syncSiblingPaneAfterEntitySave } from "./save_entity_lifecycle.js";
import { recordEntityRevision, runSerializedSave } from "./save_queue.js";
import {
    renderUnlinkedMentionsSection,
    syncUnlinkedMentionsDisclosureUi,
} from "./unlinked_mentions_view.js";
import {
    applyUnlinkedMentionLinksToFile,
    collectMentionSearchTerms,
    findUnlinkedMentionsInEntity,
} from "./wiki_aids_model.js";
import { formatErrorMessage } from "./workspace_helpers.js";

const MAX_UNLINKED_CANDIDATE_ENTITIES = 40;
const MAX_UNLINKED_MENTIONS_DISPLAY = 100;
const UNLINKED_FETCH_CONCURRENCY = 6;
const UNLINKED_FTS_PAGE_LIMIT = 50;

/**
 * @typedef {import("./wiki_aids_model.js").UnlinkedMentionOccurrence} UnlinkedMentionOccurrence
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_pane_state.js").AppBasePaneRuntimeExtended} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Invalidates cached Unlinked Mentions snapshots after vault mutations and refreshes visible
 * expanded Backlinks drawers without re-scanning when only the active document's own body changed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [changedEntityId] Optional ID of the single mutated entity, or `null` for vault-wide invalidation.
 * @param {{ skipRefresh?: boolean }} [options] Optional control flags.
 */
export function invalidateUnlinkedMentions(
    runtime,
    controllers,
    changedEntityId = null,
    options = {}
) {
    const { state } = runtime;
    const nextSeq = (state.unlinkedMentionsCatalogSeq ?? 0) + 1;
    state.unlinkedMentionsCatalogSeq = nextSeq;
    const skipRefresh = Boolean(options?.skipRefresh);

    for (const pane of runtime.getVisiblePanes()) {
        const activeDetail = pane.activeDetail;
        if (activeDetail === null) {
            continue;
        }
        const activeEntityId = activeDetail.file.entity.id;
        const termsKey = buildTermsSignature(activeDetail, pane.draftFile);
        if (
            changedEntityId !== null &&
            activeEntityId === changedEntityId &&
            pane.unlinkedMentionsTermsKey === termsKey &&
            pane.unlinkedMentionsCacheKey !== null
        ) {
            pane.unlinkedMentionsCacheKey = `${termsKey}\x1f${nextSeq}`;
            continue;
        }
        if (
            !skipRefresh &&
            isBacklinksDrawerVisible(pane) &&
            pane.unlinkedMentionsExpanded !== false
        ) {
            void syncUnlinkedMentionsForPane(runtime, controllers, pane, { force: false });
        }
    }
}

/**
 * Synchronizes Unlinked Mentions for one window or all mounted windows with visible Backlinks drawers.
 * Scans lazily ONLY when the Backlinks drawer is mounted, visible, and expanded.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional target window ID (defaults to all visible windows).
 * @param {{ force?: boolean }} [options] Optional force-refresh flag.
 * @returns {Promise<void>}
 */
export async function syncUnlinkedMentions(runtime, controllers, paneId = null, options = {}) {
    const targetPanes =
        paneId === null || paneId === undefined
            ? runtime.getVisiblePanes()
            : typeof paneId === "string" && paneId.length > 0 && runtime.windows.has(paneId)
              ? [runtime.windows.get(paneId)]
              : [];
    await Promise.all(
        targetPanes.map((pane) =>
            pane ? syncUnlinkedMentionsForPane(runtime, controllers, pane, options) : Promise.resolve()
        )
    );
}

/**
 * Toggles the collapsed/expanded state of the Unlinked Mentions section in `pane` and triggers
 * a lazy scan when expanding a stale or uncached document.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
export function toggleUnlinkedMentionsExpanded(runtime, controllers, pane) {
    pane.unlinkedMentionsExpanded = pane.unlinkedMentionsExpanded === false;
    const dom = pane.drawers.backlinks?.unlinkedMentions ?? null;
    if (dom) {
        syncUnlinkedMentionsDisclosureUi(
            dom,
            pane.unlinkedMentionsExpanded,
            runtime.shell?.createIcon ?? null
        );
    }
    if (pane.unlinkedMentionsExpanded) {
        void syncUnlinkedMentionsForPane(runtime, controllers, pane, { force: false });
    }
}

/**
 * Builds the deterministic search-term cache signature for `detail` (`entityId`, `title`, and `aliases`).
 * @param {EntityDetail} detail Active entity detail.
 * @param {NomFile | null} draftFile Optional live working draft.
 * @returns {string}
 */
function buildTermsSignature(detail, draftFile) {
    const entityId = detail?.file?.entity?.id ?? "";
    const terms = collectMentionSearchTerms(detail, draftFile);
    return `${entityId}\x1f${terms.join("\x1e")}`;
}

/**
 * Clears cached Unlinked Mentions fields on `pane` and bumps its request sequence.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function clearPaneUnlinkedMentionsState(pane) {
    pane.unlinkedMentionsRequestSeq = (pane.unlinkedMentionsRequestSeq ?? 0) + 1;
    pane.unlinkedMentionsCacheKey = null;
    pane.unlinkedMentionsInFlightKey = null;
    pane.unlinkedMentionsTermsKey = null;
    pane.unlinkedMentionsItems = [];
    pane.unlinkedMentionsTruncated = false;
    pane.unlinkedMentionsLoading = false;
}

/**
 * Fetches full `EntityDetail` records in bounded batches and extracts occurrence-level unlinked mentions.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {Array<EntitySummary>} candidates Bounded unique candidate entity summaries.
 * @param {string} targetEntityId Active target entity ID.
 * @param {string} targetTitle Active target filename-stem title.
 * @param {Array<string>} terms Normalized search terms.
 * @param {number} capturedGeneration Vault lifecycle generation guard.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {number} requestSeq Monotonic request sequence guard.
 * @returns {Promise<{ items: Array<UnlinkedMentionOccurrence>, truncated: boolean } | null>}
 */
async function fetchAndScanCandidateMentions(
    runtime,
    candidates,
    targetEntityId,
    targetTitle,
    terms,
    capturedGeneration,
    pane,
    requestSeq
) {
    const { state, transport } = runtime;
    if (typeof transport.getEntity !== "function" || candidates.length === 0) {
        return { items: [], truncated: false };
    }
    /** @type {Array<UnlinkedMentionOccurrence>} */
    const collected = [];
    let truncated = false;

    for (let index = 0; index < candidates.length; index += UNLINKED_FETCH_CONCURRENCY) {
        const batch = candidates.slice(index, index + UNLINKED_FETCH_CONCURRENCY);
        const settled = await Promise.allSettled(
            batch.map((candidate) => transport.getEntity(candidate.id))
        );
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(pane.paneId) ||
            pane.unlinkedMentionsRequestSeq !== requestSeq
        ) {
            return null;
        }
        for (const outcome of settled) {
            if (outcome.status !== "fulfilled" || !outcome.value) {
                continue;
            }
            const found = findUnlinkedMentionsInEntity(
                outcome.value,
                targetEntityId,
                targetTitle,
                terms
            );
            for (const occurrence of found) {
                if (collected.length >= MAX_UNLINKED_MENTIONS_DISPLAY) {
                    truncated = true;
                    break;
                }
                collected.push(occurrence);
            }
            if (truncated) {
                break;
            }
        }
        if (truncated) {
            break;
        }
    }

    return { items: collected, truncated };
}

/**
 * Queries SQLite FTS5 candidates for each search term and returns up to `MAX_UNLINKED_CANDIDATE_ENTITIES`
 * unique candidate entity summaries excluding `targetEntityId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} targetEntityId Active target entity ID.
 * @param {Array<string>} terms Normalized longest-first search terms.
 * @param {number} capturedGeneration Vault lifecycle generation guard.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {number} requestSeq Monotonic request sequence guard.
 * @returns {Promise<Array<EntitySummary> | null>}
 */
async function fetchCandidateEntitiesForTerms(
    runtime,
    targetEntityId,
    terms,
    capturedGeneration,
    pane,
    requestSeq
) {
    const { state, transport } = runtime;
    /** @type {Map<string, EntitySummary>} */
    const uniqueCandidates = new Map();

    for (const term of terms) {
        if (uniqueCandidates.size >= MAX_UNLINKED_CANDIDATE_ENTITIES) {
            break;
        }
        const results = await queryEntitiesBySearchTerm(transport, term);
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            !runtime.windows.has(pane.paneId) ||
            pane.unlinkedMentionsRequestSeq !== requestSeq
        ) {
            return null;
        }
        for (const summary of results) {
            if (!summary || typeof summary.id !== "string" || summary.id === targetEntityId) {
                continue;
            }
            if (!uniqueCandidates.has(summary.id)) {
                uniqueCandidates.set(summary.id, summary);
                if (uniqueCandidates.size >= MAX_UNLINKED_CANDIDATE_ENTITIES) {
                    break;
                }
            }
        }
    }

    return [...uniqueCandidates.values()].sort((left, right) => {
        const titleOrder = String(left.titlePlain || left.id).localeCompare(
            String(right.titlePlain || right.id)
        );
        if (titleOrder !== 0) {
            return titleOrder;
        }
        return String(left.relativePath ?? "").localeCompare(String(right.relativePath ?? ""));
    });
}

/**
 * Returns true when `pane`'s Backlinks drawer is mounted and currently visible.
 * @param {AppBasePaneRuntime | null | undefined} pane Candidate window runtime.
 * @returns {boolean}
 */
function isBacklinksDrawerVisible(pane) {
    return Boolean(
        pane &&
            pane.drawers.backlinks !== null &&
            pane.drawers.backlinks.unlinkedMentions &&
            pane.drawerContainers.backlinks !== null &&
            pane.drawerContainers.backlinks.hidden !== true
    );
}

/**
 * Converts one or more unlinked mention occurrences in `sourceEntityId` into canonical interlinks,
 * flushing clean/dirty open panes safely, saving with OCC revision checks, recording Undo, and
 * refreshing incoming backlinks and Unlinked Mentions in a single scan pass.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Originating Backlinks drawer window runtime.
 * @param {string} sourceEntityId Source document ID to update.
 * @param {Array<UnlinkedMentionOccurrence>} mentionsToApply Verified occurrences in `sourceEntityId`.
 * @returns {Promise<void>}
 */
async function linkUnlinkedMentionsInSource(
    runtime,
    controllers,
    pane,
    sourceEntityId,
    mentionsToApply
) {
    const { state, transport } = runtime;
    const activeDetail = pane.activeDetail;
    if (
        runtime.disposed ||
        activeDetail === null ||
        typeof sourceEntityId !== "string" ||
        sourceEntityId.length === 0 ||
        !Array.isArray(mentionsToApply) ||
        mentionsToApply.length === 0 ||
        typeof transport.getEntity !== "function"
    ) {
        return;
    }

    if (!(pane.unlinkedMentionsLinkingEntityIds instanceof Set)) {
        pane.unlinkedMentionsLinkingEntityIds = new Set();
    }
    if (pane.unlinkedMentionsLinkingEntityIds.has(sourceEntityId)) {
        return;
    }

    const capturedGeneration = state.vaultGeneration;
    const targetEntityId = activeDetail.file.entity.id;
    const targetTitle =
        typeof activeDetail.title === "string" && activeDetail.title.trim().length > 0
            ? activeDetail.title
            : extractTitleFromRelativePath(activeDetail.relativePath ?? "");
    const sourceTitle = mentionsToApply[0]?.sourceTitlePlain || sourceEntityId;

    pane.unlinkedMentionsLinkingEntityIds.add(sourceEntityId);
    renderPaneMentions(runtime, controllers, pane);

    let needsForceRefresh = false;
    try {
        const openSourcePanes = runtime
            .getVisiblePanes()
            .filter((candidate) => candidate.activeDetail?.file.entity.id === sourceEntityId);
        for (const openPane of openSourcePanes) {
            if (!isPaneDirty(controllers, openPane)) {
                continue;
            }
            if (openPane.rawMode) {
                controllers.save.setNotice(
                    `Save or revert raw edits in ${sourceTitle} before linking mentions.`,
                    "error"
                );
                return;
            }
            const flushed = await controllers.save.ensureActiveChangesSaved(openPane.paneId);
            if (!flushed || runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
        }

        const saveOutcome = await runSerializedSave(runtime, async () => {
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return { kind: "aborted" };
            }
            const freshSourceDetail = await transport.getEntity(sourceEntityId);
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return { kind: "aborted" };
            }
            const applied = applyUnlinkedMentionLinksToFile(
                freshSourceDetail.file,
                targetEntityId,
                targetTitle,
                mentionsToApply
            );
            if (!applied.changed || applied.appliedCount === 0) {
                return { kind: "stale" };
            }
            const validation = validateDraftNomFile(applied.file);
            if (!validation.valid) {
                return { kind: "invalid", message: validation.errors[0].message };
            }
            const expectedRevision =
                freshSourceDetail.revision ?? state.entityRevisions.get(sourceEntityId) ?? null;
            const patched = await tryExecuteStructuredPatch(
                transport,
                freshSourceDetail.file,
                applied.file,
                expectedRevision,
                null
            );
            const savedDetail =
                patched ?? (await transport.saveEntity(applied.file, expectedRevision));
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return { kind: "aborted" };
            }
            recordEntityRevision(state, savedDetail);
            const openSourceDoc = runtime.documentStore?.findByEntityId(sourceEntityId) ?? null;
            const anyDocPaneDirty =
                openSourceDoc !== null &&
                getPanesForDocument(runtime, openSourceDoc).some((docPane) =>
                    isPaneDirty(controllers, docPane)
                );
            if (
                openSourceDoc !== null &&
                openSourceDoc.status !== DOCUMENT_STATES.CLOSED &&
                !anyDocPaneDirty
            ) {
                openSourceDoc.updateMetadata({
                    detail: savedDetail,
                    draftFile: cloneNomFile(savedDetail.file),
                    lastSavedRawSource: savedDetail.rawNom,
                    layer2Validation: savedDetail.validation ?? null,
                    relativePath: savedDetail.relativePath,
                    revision: savedDetail.revision,
                    rulesetErrors: savedDetail.rulesetErrors ?? [],
                });
            }
            commitCatalogDeltaUi(runtime, controllers, applyEntityDetailCatalogDelta(state, savedDetail), {
                skipUnlinkedMentionsRefresh: true,
            });
            controllers.undo?.recordMutation({
                afterFile: savedDetail.file,
                beforeFile: freshSourceDetail.file,
                entityId: sourceEntityId,
                label: applied.appliedCount === 1 ? "link mention" : "link mentions",
            });
            syncSiblingPaneAfterEntitySave(runtime, controllers, pane, savedDetail);
            return {
                appliedCount: applied.appliedCount,
                kind: "linked",
                sourceTitle: savedDetail.title || sourceTitle,
            };
        });

        if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
            return;
        }
        if (saveOutcome?.kind === "stale") {
            controllers.save.setNotice(
                "Mention changed before linking. Refreshed unlinked mentions.",
                "info"
            );
            needsForceRefresh = true;
            return;
        }
        if (saveOutcome?.kind === "invalid") {
            controllers.save.setNotice(saveOutcome.message, "error");
            return;
        }
        if (saveOutcome?.kind === "linked") {
            pane.unlinkedMentionsLinkingEntityIds.delete(sourceEntityId);
            await refreshActiveEntityLinks(runtime, controllers);
            if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
                const summary =
                    saveOutcome.appliedCount === 1
                        ? `Linked mention in ${saveOutcome.sourceTitle}.`
                        : `Linked ${saveOutcome.appliedCount} mentions in ${saveOutcome.sourceTitle}.`;
                controllers.save.setNotice(summary, "success");
            }
        }
    } catch (error) {
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            const errorCode = /** @type {{ code?: string } | null} */ (error)?.code ?? null;
            if (errorCode === "revision_conflict") {
                controllers.save.setNotice(
                    "Source document changed before linking. Refreshed unlinked mentions.",
                    "info"
                );
                needsForceRefresh = true;
            } else {
                controllers.save.setNotice(formatErrorMessage(error), "error");
            }
        }
    } finally {
        pane.unlinkedMentionsLinkingEntityIds?.delete(sourceEntityId);
        if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
            if (needsForceRefresh) {
                void syncUnlinkedMentions(runtime, controllers, null, { force: true });
            } else {
                renderPaneMentions(runtime, controllers, pane);
            }
        }
    }
}

/**
 * Executes a single bounded FTS5 search query via `listEntitiesPage`, falling back to `listEntities`.
 * @param {Readonly<ScopedPluginTransport>} transport Scoped plugin transport.
 * @param {string} term Search query string.
 * @returns {Promise<Array<EntitySummary>>}
 */
async function queryEntitiesBySearchTerm(transport, term) {
    if (typeof transport.listEntitiesPage === "function") {
        const page = await transport.listEntitiesPage({
            limit: UNLINKED_FTS_PAGE_LIMIT,
            searchQuery: term,
        });
        return Array.isArray(page?.items) ? page.items : [];
    }
    if (typeof transport.listEntities === "function") {
        const items = await transport.listEntities({ searchQuery: term });
        return Array.isArray(items) ? items : [];
    }
    return [];
}

/**
 * Renders `pane`'s Unlinked Mentions section DOM via `renderUnlinkedMentionsSection`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function renderPaneMentions(runtime, controllers, pane) {
    const dom = pane.drawers.backlinks?.unlinkedMentions ?? null;
    if (!dom) {
        return;
    }
    renderUnlinkedMentionsSection(
        runtime.documentObject,
        dom,
        {
            createIcon: runtime.shell?.createIcon ?? null,
            expanded: pane.unlinkedMentionsExpanded !== false,
            filterText: pane.backlinksFilter ?? "",
            hasActiveDetail: pane.activeDetail !== null,
            items: pane.unlinkedMentionsItems ?? [],
            linkingEntityIds: pane.unlinkedMentionsLinkingEntityIds,
            loading: Boolean(pane.unlinkedMentionsLoading),
            maxDisplayCount: MAX_UNLINKED_MENTIONS_DISPLAY,
            truncated: Boolean(pane.unlinkedMentionsTruncated),
        },
        {
            onLinkMentions: (sourceEntityId, mentions) => {
                void linkUnlinkedMentionsInSource(
                    runtime,
                    controllers,
                    pane,
                    sourceEntityId,
                    mentions
                );
            },
            onNavigateMention: (sourceEntityId, blockId, openInNewWindow) => {
                controllers.navigation.handleNavigateLink(
                    sourceEntityId,
                    blockId,
                    pane.paneId,
                    openInNewWindow
                );
            },
        }
    );
}

/**
 * Runs or reuses the bounded Unlinked Mentions scan for one window when its Backlinks drawer is visible.
 * Clears stale cached items when navigating to a new document even while the section is collapsed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {{ force?: boolean }} [options] Optional force-refresh flag.
 * @returns {Promise<void>}
 */
async function syncUnlinkedMentionsForPane(runtime, controllers, pane, options = {}) {
    const dom = pane.drawers.backlinks?.unlinkedMentions ?? null;
    if (!dom) {
        return;
    }
    syncUnlinkedMentionsDisclosureUi(
        dom,
        pane.unlinkedMentionsExpanded !== false,
        runtime.shell?.createIcon ?? null
    );

    const detail = pane.activeDetail;
    if (detail === null) {
        clearPaneUnlinkedMentionsState(pane);
        renderPaneMentions(runtime, controllers, pane);
        return;
    }

    const termsKey = buildTermsSignature(detail, pane.draftFile);
    if (pane.unlinkedMentionsExpanded === false) {
        if (pane.unlinkedMentionsTermsKey !== termsKey) {
            clearPaneUnlinkedMentionsState(pane);
            renderPaneMentions(runtime, controllers, pane);
        }
        return;
    }
    if (!isBacklinksDrawerVisible(pane)) {
        return;
    }

    const force = Boolean(options.force);
    const catalogSeq = runtime.state.unlinkedMentionsCatalogSeq ?? 0;
    const cacheKey = `${termsKey}\x1f${catalogSeq}`;

    if (!force && pane.unlinkedMentionsCacheKey === cacheKey) {
        renderPaneMentions(runtime, controllers, pane);
        return;
    }
    if (!force && pane.unlinkedMentionsInFlightKey === cacheKey && pane.unlinkedMentionsLoading) {
        return;
    }

    const terms = collectMentionSearchTerms(detail, pane.draftFile);
    if (terms.length === 0) {
        pane.unlinkedMentionsCacheKey = cacheKey;
        pane.unlinkedMentionsInFlightKey = null;
        pane.unlinkedMentionsTermsKey = termsKey;
        pane.unlinkedMentionsItems = [];
        pane.unlinkedMentionsTruncated = false;
        pane.unlinkedMentionsLoading = false;
        renderPaneMentions(runtime, controllers, pane);
        return;
    }

    const capturedGeneration = runtime.state.vaultGeneration;
    const requestSeq = (pane.unlinkedMentionsRequestSeq ?? 0) + 1;
    pane.unlinkedMentionsRequestSeq = requestSeq;
    pane.unlinkedMentionsInFlightKey = cacheKey;
    pane.unlinkedMentionsLoading = true;
    if (pane.unlinkedMentionsTermsKey !== termsKey) {
        pane.unlinkedMentionsItems = [];
        pane.unlinkedMentionsTruncated = false;
    }
    renderPaneMentions(runtime, controllers, pane);

    const targetEntityId = detail.file.entity.id;
    const targetTitle =
        typeof detail.title === "string" && detail.title.trim().length > 0
            ? detail.title
            : extractTitleFromRelativePath(detail.relativePath ?? "");

    try {
        const candidates = await fetchCandidateEntitiesForTerms(
            runtime,
            targetEntityId,
            terms,
            capturedGeneration,
            pane,
            requestSeq
        );
        if (candidates === null) {
            return;
        }
        const scanned = await fetchAndScanCandidateMentions(
            runtime,
            candidates,
            targetEntityId,
            targetTitle,
            terms,
            capturedGeneration,
            pane,
            requestSeq
        );
        if (scanned === null) {
            return;
        }
        pane.unlinkedMentionsCacheKey = cacheKey;
        pane.unlinkedMentionsInFlightKey = null;
        pane.unlinkedMentionsTermsKey = termsKey;
        pane.unlinkedMentionsItems = scanned.items;
        pane.unlinkedMentionsTruncated = scanned.truncated;
        pane.unlinkedMentionsLoading = false;
        renderPaneMentions(runtime, controllers, pane);
    } catch {
        if (
            !runtime.disposed &&
            runtime.state.vaultGeneration === capturedGeneration &&
            pane.unlinkedMentionsRequestSeq === requestSeq
        ) {
            pane.unlinkedMentionsInFlightKey = null;
            pane.unlinkedMentionsLoading = false;
            renderPaneMentions(runtime, controllers, pane);
        }
    }
}
