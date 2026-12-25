// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window Search drawer filtering, Quick Switcher overlay, clipboard copy notices,
 * Right drawer inspector views (Backlinks, Outgoing links, Blocks outline), and block scrolling for `app-base`.
 */

import { computeHeadingNumbers } from "./editor_model.js";
import { inlineToPlainText } from "./inline.js";
import { getBlockFieldString } from "./nom_ast_helpers.js";
import {
    appendEntityListPage,
    formatBlockTypeLabel,
    renderBacklinks,
    renderBlockOutline,
    renderEntityList,
    renderOutgoingLinks,
    renderQuickSwitcherList,
} from "./views.js";
import { syncSearchDirectiveFilters } from "./workspace_dom.js";
import {
    filterQuickSwitcherEntities,
    focusAndPlaceCaret,
    formatErrorMessage,
} from "./workspace_helpers.js";
import { getActiveTab } from "./workspace_model.js";

const LAST_SEARCH_CACHE_KEY = new WeakMap();
const MAX_CLIPBOARD_NOTICE_LABEL_LENGTH = 64;
const QUICK_SWITCHER_LIMIT = 14;
export const SEARCH_PAGE_SIZE = 50;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 * @typedef {import("./workspace_types.js").AppBaseState} AppBaseState
 */

/**
 * Queries the first page of the backend entity list using `state.searchQuery` and directive filter,
 * rendering results into every window with a mounted Search drawer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function applySearchAndFilter(runtime, controllers) {
    const mountedSearchPanes = runtime
        .getVisiblePanes()
        .filter((pane) => pane.drawers.search !== null);
    if (mountedSearchPanes.length === 0) {
        return;
    }
    const { state } = runtime;
    const capturedGeneration = state.vaultGeneration;
    state.searchRequestSeq = (state.searchRequestSeq ?? 0) + 1;
    const capturedRequestSeq = state.searchRequestSeq;
    state.searchLoading = true;
    try {
        const searchQuery = String(state.searchQuery ?? "").trim();
        const baseFilter = {
            directive: state.filterDirective === "all" ? null : state.filterDirective,
            searchQuery: searchQuery.length > 0 ? searchQuery : null,
        };
        const page = await fetchSearchEntitiesPage(runtime, baseFilter, {
            cursor: null,
            offset: 0,
        });
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            state.searchRequestSeq !== capturedRequestSeq
        ) {
            return;
        }
        state.searchResults = page.items;
        state.searchTotalCount = page.totalCount;
        state.searchHasMore = page.hasMore;
        state.searchNextCursor = page.nextCursor;
        state.searchNextOffset = page.nextOffset;
        state.searchLoading = false;
        LAST_SEARCH_CACHE_KEY.set(state, {
            filterDirective: state.filterDirective,
            query: searchQuery,
            vaultGeneration: capturedGeneration,
        });

        for (const pane of runtime.getVisiblePanes()) {
            renderCachedSearchIntoPane(runtime, controllers, pane);
        }
    } catch (error) {
        if (
            !runtime.disposed &&
            state.vaultGeneration === capturedGeneration &&
            state.searchRequestSeq === capturedRequestSeq
        ) {
            state.searchLoading = false;
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Loads the next page of Search drawer results and appends only newly fetched rows across mounted Search drawers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function loadMoreSearchResults(runtime, controllers) {
    const mountedSearchPanes = runtime
        .getVisiblePanes()
        .filter((pane) => pane.drawers.search !== null);
    const { state } = runtime;
    if (mountedSearchPanes.length === 0 || !state.searchHasMore || state.searchLoading) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const capturedRequestSeq = state.searchRequestSeq ?? 0;
    state.searchLoading = true;
    try {
        const searchQuery = String(state.searchQuery ?? "").trim();
        const baseFilter = {
            directive: state.filterDirective === "all" ? null : state.filterDirective,
            searchQuery: searchQuery.length > 0 ? searchQuery : null,
        };
        const page = await fetchSearchEntitiesPage(runtime, baseFilter, {
            cursor: state.searchNextCursor ?? null,
            offset:
                state.searchNextCursor === null || state.searchNextCursor === undefined
                    ? (state.searchNextOffset ?? state.searchResults.length)
                    : null,
        });
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            state.searchRequestSeq !== capturedRequestSeq
        ) {
            return;
        }
        const existingIds = new Set(state.searchResults.map((entry) => entry.id));
        const newlyLoaded = page.items.filter((entry) => !existingIds.has(entry.id));
        state.searchResults = [...state.searchResults, ...newlyLoaded];
        state.searchTotalCount = page.totalCount;
        state.searchHasMore = page.hasMore;
        state.searchNextCursor = page.nextCursor;
        state.searchNextOffset = page.nextOffset;
        state.searchLoading = false;

        for (const pane of runtime.getVisiblePanes()) {
            const searchElements = pane.drawers.search;
            if (!searchElements) {
                continue;
            }
            appendEntityListPage(
                searchElements.searchResultsList,
                newlyLoaded,
                pane.activeDetail?.file.entity.id ?? null,
                (entityId, openInNewTab) => {
                    void controllers.navigation.openEntityById(entityId, null, {
                        inNewTab: openInNewTab,
                        paneId: pane.paneId,
                    });
                },
                buildSearchPaginationConfig(runtime, controllers)
            );
        }
    } catch (error) {
        if (
            !runtime.disposed &&
            state.vaultGeneration === capturedGeneration &&
            state.searchRequestSeq === capturedRequestSeq
        ) {
            state.searchLoading = false;
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Builds the pagination footer callback configuration for the Search results renderer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {{ hasMore: boolean, loadedCount: number, loadingMore: boolean, onLoadMore: () => void, totalCount: number }}
 */
function buildSearchPaginationConfig(runtime, controllers) {
    const { state } = runtime;
    return {
        hasMore: Boolean(state.searchHasMore),
        loadedCount: state.searchResults.length,
        loadingMore: Boolean(state.searchLoading),
        onLoadMore: () => {
            void loadMoreSearchResults(runtime, controllers);
        },
        totalCount: state.searchTotalCount,
    };
}

/**
 * Fetches one paginated page of entities via `listEntitiesPage`, falling back to `listEntities`
 * for minimal test transports that only implement the legacy list method.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {{ directive: string | null, searchQuery: string | null }} baseFilter Active filter fields.
 * @param {{ cursor: string | null, offset: number | null }} pageWindow Requested page cursor or offset.
 * @returns {Promise<EntityPage>}
 */
async function fetchSearchEntitiesPage(runtime, baseFilter, pageWindow) {
    if (typeof runtime.transport.listEntitiesPage === "function") {
        /** @type {EntityFilter} */
        const filter = {
            directive: baseFilter.directive,
            limit: SEARCH_PAGE_SIZE,
            searchQuery: baseFilter.searchQuery,
        };
        if (typeof pageWindow.cursor === "string" && pageWindow.cursor.length > 0) {
            filter.cursor = pageWindow.cursor;
        } else if (Number.isSafeInteger(pageWindow.offset) && pageWindow.offset > 0) {
            filter.offset = pageWindow.offset;
        }
        return runtime.transport.listEntitiesPage(filter);
    }
    const entities = await runtime.transport.listEntities(baseFilter);
    return {
        hasMore: false,
        items: entities,
        limit: entities.length,
        nextCursor: null,
        nextOffset: null,
        offset: 0,
        totalCount: entities.length,
    };
}

/**
 * Closes the Quick Switcher overlay.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function closeQuickSwitcher(runtime) {
    runtime.state.quickSwitcherOpen = false;
    runtime.elements.quickSwitcher.quickSwitcherOverlay.hidden = true;
}

/**
 * Copies a `[[...]]` interlink token to the system clipboard or falls back to displaying a toast notice.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} token Interlink token text.
 * @returns {Promise<void>}
 */
export async function copyInterlinkToken(runtime, controllers, token) {
    if (runtime.disposed || typeof token !== "string" || token.length === 0) {
        return;
    }
    const copied = await writeTextToClipboard(runtime, token);
    if (runtime.disposed) {
        return;
    }
    if (copied) {
        controllers.save.setNotice(`Copied ${token}.`, "success");
        return;
    }
    controllers.save.setNotice(`Interlink token: ${token}`);
}

/**
 * Copies plain text to the system clipboard and posts a concise notice.
 * Returns `true` when the clipboard write succeeded.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} text Plain text payload to copy.
 * @param {string} [label] Concise noun phrase describing copied content.
 * @returns {Promise<boolean>}
 */
export async function copyPlainText(runtime, controllers, text, label = "text") {
    if (runtime.disposed) {
        return false;
    }
    const normalized = typeof text === "string" ? text : "";
    if (normalized.length === 0) {
        return false;
    }
    const safeLabel = normalizeClipboardNoticeLabel(label);
    const copied = await writeTextToClipboard(runtime, normalized);
    if (runtime.disposed) {
        return copied;
    }
    if (copied) {
        controllers.save.setNotice(`Copied ${safeLabel}.`, "success");
        return true;
    }
    controllers.save.setNotice("Clipboard access is unavailable.", "error");
    return false;
}

/**
 * Opens and focuses the Quick Switcher modal overlay.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function openQuickSwitcher(runtime, controllers) {
    const { autocomplete, elements, state } = runtime;
    autocomplete.close();
    state.quickSwitcherOpen = true;
    state.quickSwitcherIndex = 0;
    elements.quickSwitcher.quickSwitcherInput.value = "";
    elements.quickSwitcher.quickSwitcherOverlay.hidden = false;
    updateQuickSwitcherList(runtime, controllers);
    focusAndPlaceCaret(elements.quickSwitcher.quickSwitcherInput);
}

/**
 * Invalidates the cached Search query snapshot so the next Search drawer activation fetches fresh results.
 * @param {AppBaseState | null | undefined} state Shared workspace state.
 */
export function invalidateSearchCache(state) {
    if (state && typeof state === "object") {
        LAST_SEARCH_CACHE_KEY.delete(state);
    }
}

/**
 * Returns true when `state.searchResults` is already populated for the current query, filter, and vault generation.
 * @param {AppBaseState | null | undefined} state Shared workspace state.
 * @returns {boolean}
 */
export function isSearchCacheCurrent(state) {
    if (!state || typeof state !== "object") {
        return false;
    }
    const cached = LAST_SEARCH_CACHE_KEY.get(state);
    if (!cached) {
        return false;
    }
    return (
        cached.vaultGeneration === state.vaultGeneration &&
        cached.filterDirective === state.filterDirective &&
        cached.query === String(state.searchQuery ?? "").trim()
    );
}

/**
 * Renders cached `state.searchResults` into `paneId`'s Search drawer when fresh, or queries page 1 otherwise.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} [paneId] Target window ID.
 * @returns {Promise<void>}
 */
export async function openOrRenderCachedSearch(runtime, controllers, paneId) {
    const pane = runtime.getPane(paneId ?? null);
    if (pane === null || pane.drawers.search === null) {
        return;
    }
    if (!runtime.state.searchLoading && isSearchCacheCurrent(runtime.state)) {
        renderCachedSearchIntoPane(runtime, controllers, pane);
        return;
    }
    await applySearchAndFilter(runtime, controllers);
}

/**
 * Smoothly scrolls a rendered building block card into view inside `paneId`'s display workspace,
 * matching `[data-block-id]` elements safely via `dataset.blockId === blockId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} blockId Target block ID.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function scrollToBlock(runtime, blockId, paneId) {
    const viewport = runtime.getPane(paneId)?.viewport;
    if (!blockId || !viewport) {
        return;
    }
    const candidates = viewport.displayBlocks.querySelectorAll?.("[data-block-id]") ?? [];
    let targetCard = null;
    for (const candidate of candidates) {
        if (candidate.dataset?.blockId === blockId) {
            targetCard = candidate;
            break;
        }
    }
    if (targetCard && typeof targetCard.scrollIntoView === "function") {
        targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
    }
}

/**
 * Updates active row highlighting in mounted Search lists without refetching page 1 from the backend.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | null} [paneId] Optional single window ID to update (defaults to all visible windows).
 */
export function syncSearchActiveSelection(runtime, paneId = null) {
    const targetPanes = resolveBroadcastTargetPanes(runtime, paneId);
    for (const pane of targetPanes) {
        const listNode = pane?.drawers.search?.searchResultsList ?? null;
        if (!listNode || typeof listNode.querySelectorAll !== "function") {
            continue;
        }
        const activeEntityId = pane.activeDetail?.file.entity.id ?? null;
        for (const item of listNode.querySelectorAll(".doc-item")) {
            const itemElement = /** @type {HTMLElement} */ (item);
            const itemEntityId =
                itemElement.getAttribute?.("data-entity-id") ?? itemElement.dataset?.entityId ?? null;
            itemElement.classList?.toggle(
                "doc-item-active",
                activeEntityId !== null && itemEntityId === activeEntityId
            );
        }
    }
}

/**
 * Synchronizes mounted Right drawer views (Backlinks, Outgoing links, Blocks outline) for `paneId`
 * (or every mounted window when `paneId` is omitted).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional single window ID to update.
 */
export function syncRightPanelViews(runtime, controllers, paneId = null) {
    const targetPanes = resolveBroadcastTargetPanes(runtime, paneId);
    for (const pane of targetPanes) {
        if (!pane) {
            continue;
        }
        syncBacklinksView(controllers, pane);
        syncOutgoingLinksView(controllers, pane);
        syncOutlineView(runtime, pane);
    }
}

/**
 * Synchronizes the dynamic Search directive filter bar from `state.activeSchema` on `paneId` or all mounted Search drawers.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Optional single window ID to update.
 */
export function syncSearchFilters(runtime, controllers, paneId = null) {
    const { documentObject, state } = runtime;
    const validDirectives = new Set(
        (state.activeSchema?.entityRules ?? []).map((rule) => rule.directive)
    );
    if (state.filterDirective !== "all" && !validDirectives.has(state.filterDirective)) {
        state.filterDirective = "all";
    }
    const targetPanes = resolveBroadcastTargetPanes(runtime, paneId);
    for (const pane of targetPanes) {
        const searchElements = pane?.drawers.search ?? null;
        if (!searchElements?.filterRow) {
            continue;
        }
        syncSearchDirectiveFilters(
            documentObject,
            searchElements.filterRow,
            state.activeSchema,
            state.filterDirective,
            (directive) => {
                state.filterDirective = directive;
                syncSearchFilters(runtime, controllers);
                void applySearchAndFilter(runtime, controllers);
                runtime.markSessionStateDirty();
            }
        );
    }
}

/**
 * Refreshes the filtered Quick Switcher candidate list and active selection highlight.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function updateQuickSwitcherList(runtime, controllers) {
    const { elements, state } = runtime;
    const query = elements.quickSwitcher.quickSwitcherInput.value ?? "";
    state.quickSwitcherCandidates = filterQuickSwitcherEntities(
        state.allEntities,
        query,
        QUICK_SWITCHER_LIMIT
    );
    state.quickSwitcherIndex = Math.min(
        state.quickSwitcherIndex,
        Math.max(0, state.quickSwitcherCandidates.length - 1)
    );
    renderQuickSwitcherList(
        elements.quickSwitcher.quickSwitcherList,
        state.quickSwitcherCandidates,
        state.quickSwitcherIndex,
        (entityId, openInNewTab) => {
            closeQuickSwitcher(runtime);
            void controllers.navigation.openEntityById(entityId, null, {
                inNewTab: openInNewTab,
            });
        }
    );
}

/**
 * Sanitizes a clipboard notice noun phrase by stripping ASCII/C1 control characters and bounding length.
 * @param {unknown} rawLabel Caller-supplied label noun phrase.
 * @returns {string}
 */
function normalizeClipboardNoticeLabel(rawLabel) {
    if (typeof rawLabel !== "string") {
        return "text";
    }
    const scanLimit = Math.min(rawLabel.length, 256);
    let cleaned = "";
    for (let index = 0; index < scanLimit; index += 1) {
        const code = rawLabel.charCodeAt(index);
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
            continue;
        }
        cleaned += rawLabel[index];
        if (cleaned.length >= MAX_CLIPBOARD_NOTICE_LABEL_LENGTH) {
            break;
        }
    }
    const trimmed = cleaned.trim();
    return trimmed.length > 0 ? trimmed : "text";
}

/**
 * Updates `pane`'s Right-drawer incoming Backlinks list and count badge from `pane.activeDetail`.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function syncBacklinksView(controllers, pane) {
    const backlinksElements = pane.drawers.backlinks;
    if (!backlinksElements) {
        return;
    }
    const detail = pane.activeDetail;
    const allBacklinks = detail?.backlinks ?? [];
    const needle = pane.backlinksFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? allBacklinks
            : allBacklinks.filter(
                  (entry) =>
                      String(entry.sourceTitlePlain || entry.sourceEntityId)
                          .toLowerCase()
                          .includes(needle) ||
                      String(entry.sourceRelativePath ?? "").toLowerCase().includes(needle)
              );
    backlinksElements.countNode.textContent = String(allBacklinks.length);
    if (detail === null) {
        backlinksElements.listNode.replaceChildren();
        return;
    }
    renderBacklinks(backlinksElements.listNode, filtered, (targetId, blockId) => {
        controllers.navigation.handleNavigateLink(targetId, blockId, pane.paneId);
    });
}

/**
 * Updates `pane`'s Right-drawer Outgoing Interlinks list and count badge from `pane.activeDetail`.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function syncOutgoingLinksView(controllers, pane) {
    const outgoingElements = pane.drawers.outgoing;
    if (!outgoingElements) {
        return;
    }
    const detail = pane.activeDetail;
    const allOutgoing = detail?.outgoingLinks ?? [];
    const needle = pane.outgoingFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? allOutgoing
            : allOutgoing.filter(
                  (entry) =>
                      String(entry.targetTitlePlain || entry.targetEntityId)
                          .toLowerCase()
                          .includes(needle) ||
                      String(entry.sourceField ?? "").toLowerCase().includes(needle)
              );
    outgoingElements.countNode.textContent = String(allOutgoing.length);
    if (detail === null) {
        outgoingElements.listNode.replaceChildren();
        return;
    }
    renderOutgoingLinks(outgoingElements.listNode, filtered, (targetId, blockId) => {
        controllers.navigation.handleNavigateLink(targetId, blockId, pane.paneId);
    });
}

/**
 * Renders the currently cached `state.searchResults` slice into one mounted Search drawer pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function renderCachedSearchIntoPane(runtime, controllers, pane) {
    const searchElements = pane.drawers.search;
    if (!searchElements) {
        return;
    }
    renderEntityList(
        searchElements.searchResultsList,
        runtime.state.searchResults,
        pane.activeDetail?.file.entity.id ?? null,
        (entityId, openInNewTab) => {
            void controllers.navigation.openEntityById(entityId, null, {
                inNewTab: openInNewTab,
                paneId: pane.paneId,
            });
        },
        buildSearchPaginationConfig(runtime, controllers)
    );
}

/**
 * Resolves panes for targeted or broadcast UI updates, returning `[]` when an explicit `paneId` is closed.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string | null | undefined} paneId Optional single window ID.
 * @returns {Array<AppBasePaneRuntime>}
 */
function resolveBroadcastTargetPanes(runtime, paneId) {
    if (paneId === null || paneId === undefined) {
        return runtime.getVisiblePanes();
    }
    if (typeof paneId === "string" && paneId.length > 0 && runtime.windows?.has(paneId)) {
        const target = runtime.windows.get(paneId);
        return target ? [target] : [];
    }
    return [];
}

/**
 * Updates `pane`'s Right-drawer Blocks Outline list and count badge from `pane.activeDetail`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 */
function syncOutlineView(runtime, pane) {
    const outlineElements = pane.drawers.outline;
    if (!outlineElements) {
        return;
    }
    const detail = pane.activeDetail;
    const allBlocks =
        detail === null ? [] : (pane.draftFile?.entity.blocks ?? detail.file.entity.blocks);
    const headingNumbers = computeHeadingNumbers(allBlocks);
    const needle = pane.outlineFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? allBlocks
            : allBlocks.filter((block) => {
                  const headingPlain =
                      block.directive === "heading"
                          ? inlineToPlainText(getBlockFieldString(block, "text", "")).toLowerCase()
                          : "";
                  const headingNumber = (headingNumbers.get(block.id) ?? "").toLowerCase();
                  return (
                      String(block.id ?? "").toLowerCase().includes(needle) ||
                      String(block.directive ?? "").toLowerCase().includes(needle) ||
                      formatBlockTypeLabel(block).toLowerCase().includes(needle) ||
                      headingPlain.includes(needle) ||
                      headingNumber.includes(needle)
                  );
              });
    outlineElements.countNode.textContent = String(allBlocks.length);
    if (detail === null) {
        outlineElements.listNode.replaceChildren();
        return;
    }
    renderBlockOutline(
        outlineElements.listNode,
        filtered,
        pane.highlightedBlockId,
        (blockId) => {
            toggleOutlineBlockHighlight(runtime, pane, blockId);
        },
        headingNumbers
    );
}

/**
 * Toggles `pane`'s viewport and outline highlight for `blockId` directly in place without rebuilding the workspace.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} blockId Target building block ID.
 */
function toggleOutlineBlockHighlight(runtime, pane, blockId) {
    const nextBlockId = pane.highlightedBlockId === blockId ? null : blockId;
    pane.highlightedBlockId = nextBlockId;
    const activeTab = getActiveTab(runtime.state.workspace, pane.paneId);
    if (activeTab !== null) {
        activeTab.highlightedBlockId = nextBlockId;
    }

    const displayBlocks = pane.viewport?.displayBlocks ?? null;
    if (displayBlocks && typeof displayBlocks.querySelectorAll === "function") {
        for (const card of displayBlocks.querySelectorAll("[data-block-id]")) {
            card.classList?.toggle(
                "block-card-highlighted",
                nextBlockId !== null && card.dataset?.blockId === nextBlockId
            );
        }
    }

    const outlineList = pane.drawers.outline?.listNode ?? null;
    if (outlineList && typeof outlineList.querySelectorAll === "function") {
        const expectedSuffix = nextBlockId !== null ? `:${nextBlockId}` : null;
        for (const item of outlineList.querySelectorAll(".outline-item")) {
            const idNode = item.querySelector?.(".outline-item-id") ?? null;
            const isActive = expectedSuffix !== null && idNode?.textContent === expectedSuffix;
            item.classList?.toggle("outline-item-active", isActive);
            item.setAttribute?.("aria-pressed", String(isActive));
        }
    }

    if (nextBlockId !== null) {
        scrollToBlock(runtime, nextBlockId, pane.paneId);
    }
    runtime.markSessionStateDirty();
}

/**
 * Writes text to the system clipboard via `shell.copyText` (falling back to Web Clipboard in standalone tests).
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} text Verbatim text payload.
 * @returns {Promise<boolean>}
 */
async function writeTextToClipboard(runtime, text) {
    if (typeof runtime.shell?.copyText === "function") {
        try {
            return Boolean(await runtime.shell.copyText(text));
        } catch {
            return false;
        }
    }
    const writeText = runtime.globalObject?.navigator?.clipboard?.writeText;
    if (typeof writeText === "function") {
        try {
            await writeText.call(runtime.globalObject.navigator.clipboard, text);
            return true;
        } catch {
            // Fall through and report unavailable clipboard.
        }
    }
    return false;
}
