// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window Search drawer filtering, Quick Switcher overlay, clipboard copy notices,
 * Right drawer inspector views (Backlinks, Outgoing links, Blocks outline), and block scrolling for `app-base`.
 */

import { computeHeadingNumbers } from "./editor_model.js";
import { inlineToPlainText } from "./inline.js";
import { getBlockFieldString } from "./nom_ast_helpers.js";
import { buildQuickSwitcherDom } from "./panel_dom.js";
import { RAW_EDITOR_LINE_HEIGHT_PX, syncRawEditorScroll } from "./raw_editor.js";
import { normalizeTagString } from "./tags_model.js";
import {
    appendEntityListPage,
    formatBlockTypeLabel,
    renderBacklinks,
    renderBlockOutline,
    renderEntityList,
    renderOutgoingLinks,
    renderQuickSwitcherList,
    syncBlockOutlineHighlight,
} from "./views.js";
import { syncSearchDirectiveFilters } from "./workspace_dom.js";
import {
    filterQuickSwitcherItems,
    focusAndPlaceCaret,
    formatErrorMessage,
} from "./workspace_helpers.js";
import { getActiveWindowView } from "./workspace_model.js";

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
export async function applySearchAndFilter(runtime, controllers, paneId = null) {
    const targetPanes = resolveBroadcastTargetPanes(runtime, paneId).filter(
        (pane) => pane?.drawers.search !== null
    );
    if (targetPanes.length === 0) {
        return;
    }
    await Promise.all(
        targetPanes.map((pane) => applySearchForPane(runtime, controllers, pane))
    );
}

/**
 * Queries page 1 of the backend entity list for one window's independent Search drawer state.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @returns {Promise<void>}
 */
async function applySearchForPane(runtime, controllers, pane) {
    const { state } = runtime;
    const capturedGeneration = state.vaultGeneration;
    const capturedCacheEpoch = state.searchCacheEpoch ?? 0;
    pane.searchRequestSeq = (pane.searchRequestSeq ?? 0) + 1;
    const capturedRequestSeq = pane.searchRequestSeq;
    pane.searchLoading = true;
    try {
        const searchQuery = String(pane.searchQuery ?? "").trim();
        const tagFilter = normalizeTagString(pane.searchTagFilter ?? "");
        const filterDirective = pane.filterDirective || "all";
        const baseFilter = {
            directive: filterDirective === "all" ? null : filterDirective,
            entityFieldName: tagFilter.length > 0 ? "tags" : null,
            entityFieldPrefix: tagFilter.length > 0 ? tagFilter : null,
            searchQuery: searchQuery.length > 0 ? searchQuery : null,
        };
        const page = await fetchSearchEntitiesPage(runtime, baseFilter, {
            cursor: null,
            offset: 0,
        });
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            (runtime.windows && !runtime.windows.has(pane.paneId)) ||
            pane.searchRequestSeq !== capturedRequestSeq
        ) {
            return;
        }
        pane.searchResults = page.items;
        pane.searchTotalCount = page.totalCount;
        pane.searchHasMore = page.hasMore;
        pane.searchNextCursor = page.nextCursor;
        pane.searchNextOffset = page.nextOffset;
        pane.searchLoading = false;
        if (runtime.getFocusedPane() === pane || !runtime.windows || runtime.windows.size <= 1) {
            state.searchQuery = pane.searchQuery ?? "";
            state.filterDirective = filterDirective;
            state.searchResults = page.items;
            state.searchTotalCount = page.totalCount;
            state.searchHasMore = page.hasMore;
            state.searchNextCursor = page.nextCursor;
            state.searchNextOffset = page.nextOffset;
            state.searchLoading = false;
        }
        LAST_SEARCH_CACHE_KEY.set(pane, {
            cacheEpoch: capturedCacheEpoch,
            filterDirective,
            query: searchQuery,
            tagFilter,
            vaultGeneration: capturedGeneration,
        });
        LAST_SEARCH_CACHE_KEY.set(state, {
            cacheEpoch: capturedCacheEpoch,
            filterDirective,
            query: searchQuery,
            tagFilter,
            vaultGeneration: capturedGeneration,
        });

        renderCachedSearchIntoPane(runtime, controllers, pane);
    } catch (error) {
        if (
            !runtime.disposed &&
            state.vaultGeneration === capturedGeneration &&
            pane.searchRequestSeq === capturedRequestSeq
        ) {
            pane.searchLoading = false;
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Loads the next page of Search drawer results for `paneId` and appends newly fetched rows.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Target window ID.
 * @returns {Promise<void>}
 */
export async function loadMoreSearchResults(runtime, controllers, paneId = null) {
    const pane = typeof runtime.getPane === "function"
        ? runtime.getPane(paneId)
        : runtime.getFocusedPane();
    const { state } = runtime;
    if (
        pane === null ||
        pane.drawers.search === null ||
        !pane.searchHasMore ||
        pane.searchLoading
    ) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const capturedRequestSeq = pane.searchRequestSeq ?? 0;
    pane.searchLoading = true;
    try {
        const searchQuery = String(pane.searchQuery ?? "").trim();
        const tagFilter = normalizeTagString(pane.searchTagFilter ?? "");
        const filterDirective = pane.filterDirective || "all";
        const baseFilter = {
            directive: filterDirective === "all" ? null : filterDirective,
            entityFieldName: tagFilter.length > 0 ? "tags" : null,
            entityFieldPrefix: tagFilter.length > 0 ? tagFilter : null,
            searchQuery: searchQuery.length > 0 ? searchQuery : null,
        };
        const page = await fetchSearchEntitiesPage(runtime, baseFilter, {
            cursor: pane.searchNextCursor ?? null,
            offset:
                pane.searchNextCursor === null || pane.searchNextCursor === undefined
                    ? (pane.searchNextOffset ?? pane.searchResults.length)
                    : null,
        });
        if (
            runtime.disposed ||
            state.vaultGeneration !== capturedGeneration ||
            (runtime.windows && !runtime.windows.has(pane.paneId)) ||
            pane.searchRequestSeq !== capturedRequestSeq
        ) {
            return;
        }
        const existingIds = new Set(pane.searchResults.map((entry) => entry.id));
        const newlyLoaded = page.items.filter((entry) => !existingIds.has(entry.id));
        pane.searchResults = [...pane.searchResults, ...newlyLoaded];
        pane.searchTotalCount = page.totalCount;
        pane.searchHasMore = page.hasMore;
        pane.searchNextCursor = page.nextCursor;
        pane.searchNextOffset = page.nextOffset;
        pane.searchLoading = false;
        if (runtime.getFocusedPane() === pane || !runtime.windows || runtime.windows.size <= 1) {
            state.searchResults = pane.searchResults;
            state.searchTotalCount = page.totalCount;
            state.searchHasMore = page.hasMore;
            state.searchNextCursor = page.nextCursor;
            state.searchNextOffset = page.nextOffset;
            state.searchLoading = false;
        }

        const searchElements = pane.drawers.search;
        if (searchElements) {
            appendEntityListPage(
                searchElements.searchResultsList,
                newlyLoaded,
                pane.activeDetail?.file.entity.id ?? null,
                (entityId, openInNewWindow) => {
                    void controllers.navigation.openEntityById(entityId, null, {
                        inNewWindow: openInNewWindow,
                        paneId: pane.paneId,
                    });
                },
                buildSearchPaginationConfig(runtime, controllers, pane)
            );
        }
    } catch (error) {
        if (
            !runtime.disposed &&
            state.vaultGeneration === capturedGeneration &&
            pane.searchRequestSeq === capturedRequestSeq
        ) {
            pane.searchLoading = false;
            controllers.save.setNotice(formatErrorMessage(error), "error");
        }
    }
}

/**
 * Builds the pagination footer callback configuration for one window's Search results renderer.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @returns {{ hasMore: boolean, highlightQuery: string, loadedCount: number, loadingMore: boolean, onLoadMore: () => void, totalCount: number }}
 */
function buildSearchPaginationConfig(runtime, controllers, pane) {
    return {
        hasMore: Boolean(pane.searchHasMore),
        highlightQuery: String(pane.searchQuery ?? "").trim(),
        loadedCount: pane.searchResults.length,
        loadingMore: Boolean(pane.searchLoading),
        onLoadMore: () => {
            void loadMoreSearchResults(runtime, controllers, pane.paneId);
        },
        totalCount: pane.searchTotalCount,
    };
}

/**
 * Fetches one paginated page of entities via `listEntitiesPage`, falling back to `listEntities`
 * for minimal test transports that only implement the legacy list method.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {{ directive: string | null, entityFieldName?: string | null, entityFieldPrefix?: string | null, entityFieldValue?: string | null, searchQuery: string | null }} baseFilter Active filter fields.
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
        if (baseFilter.entityFieldName && baseFilter.entityFieldPrefix) {
            filter.entityFieldName = baseFilter.entityFieldName;
            filter.entityFieldPrefix = baseFilter.entityFieldPrefix;
        } else if (baseFilter.entityFieldName && baseFilter.entityFieldValue) {
            filter.entityFieldName = baseFilter.entityFieldName;
            filter.entityFieldValue = baseFilter.entityFieldValue;
        }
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
 * Closes the Quick Switcher modal dialog.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 */
export function closeQuickSwitcher(runtime) {
    runtime.state.quickSwitcherOpen = false;
    if (runtime.quickSwitcherDialogHandle !== null) {
        const handle = runtime.quickSwitcherDialogHandle;
        runtime.quickSwitcherDialogHandle = null;
        handle.close();
    }
    const fallbackOverlay = runtime.elements.quickSwitcher?.quickSwitcherBody ?? null;
    if (fallbackOverlay?.parentNode === runtime.documentObject.body) {
        fallbackOverlay.parentNode.removeChild(fallbackOverlay);
    }
    runtime.elements.quickSwitcher = null;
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
    const { autocomplete, documentObject, shell, state } = runtime;
    autocomplete.close();
    closeQuickSwitcher(runtime);

    const qsElements = buildQuickSwitcherDom(documentObject);
    runtime.elements.quickSwitcher = qsElements;
    state.quickSwitcherOpen = true;
    state.quickSwitcherIndex = 0;
    qsElements.quickSwitcherInput.value = "";

    const handleInput = () => {
        state.quickSwitcherIndex = 0;
        updateQuickSwitcherList(runtime, controllers);
    };
    const handleKeydown = (event) => {
        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (state.quickSwitcherCandidates.length > 0) {
                state.quickSwitcherIndex =
                    (state.quickSwitcherIndex + 1) % state.quickSwitcherCandidates.length;
                updateQuickSwitcherList(runtime, controllers);
            }
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (state.quickSwitcherCandidates.length > 0) {
                state.quickSwitcherIndex =
                    (state.quickSwitcherIndex - 1 + state.quickSwitcherCandidates.length) %
                    state.quickSwitcherCandidates.length;
                updateQuickSwitcherList(runtime, controllers);
            }
        } else if (event.key === "Enter") {
            event.preventDefault();
            const chosen = state.quickSwitcherCandidates[state.quickSwitcherIndex];
            if (chosen) {
                const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
                closeQuickSwitcher(runtime);
                openQuickSwitcherCandidate(controllers, chosen, openInNewWindow);
            }
        } else if (event.key === "Escape") {
            event.preventDefault();
            closeQuickSwitcher(runtime);
        }
    };
    const handleCloseClick = () => {
        closeQuickSwitcher(runtime);
    };
    qsElements.quickSwitcherInput.addEventListener("input", handleInput);
    qsElements.quickSwitcherInput.addEventListener("keydown", handleKeydown);
    qsElements.quickSwitcherClose.addEventListener("click", handleCloseClick);

    const cleanupListeners = () => {
        qsElements.quickSwitcherInput.removeEventListener("input", handleInput);
        qsElements.quickSwitcherInput.removeEventListener("keydown", handleKeydown);
        qsElements.quickSwitcherClose.removeEventListener("click", handleCloseClick);
        state.quickSwitcherOpen = false;
        runtime.quickSwitcherDialogHandle = null;
        runtime.elements.quickSwitcher = null;
    };

    if (typeof shell.showDialog === "function") {
        runtime.quickSwitcherDialogHandle = shell.showDialog({
            body: (dialogBody) => {
                dialogBody.appendChild(qsElements.quickSwitcherBody);
                return cleanupListeners;
            },
            title: "Go to file",
            width: "md",
        });
    } else if (documentObject.body) {
        documentObject.body.appendChild(qsElements.quickSwitcherBody);
    }

    updateQuickSwitcherList(runtime, controllers);
    focusAndPlaceCaret(qsElements.quickSwitcherInput);
}

/**
 * Opens a selected Quick Switcher candidate (`.nom` entity or non-`.nom`/invalid vault file).
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {any} candidate Selected Quick Switcher item.
 * @param {boolean} openInNewWindow Whether to spawn a new tiled window.
 */
function openQuickSwitcherCandidate(controllers, candidate, openInNewWindow) {
    if (candidate?.kind === "vault_file" && typeof candidate.relativePath === "string") {
        void controllers.navigation.openVaultFileByPath(candidate.relativePath, {
            inNewWindow: openInNewWindow,
        });
        return;
    }
    const entityId = candidate?.entityId ?? candidate?.id ?? null;
    if (typeof entityId === "string" && entityId.length > 0) {
        void controllers.navigation.openEntityById(entityId, null, {
            inNewWindow: openInNewWindow,
        });
    }
}

/**
 * Invalidates cached Search query snapshots so the next Search drawer activation fetches fresh results.
 * @param {AppBaseState | null | undefined} state Shared workspace state.
 */
export function invalidateSearchCache(state) {
    if (state && typeof state === "object") {
        state.searchCacheEpoch = (state.searchCacheEpoch ?? 0) + 1;
        LAST_SEARCH_CACHE_KEY.delete(state);
    }
}

/**
 * Returns true when search results are already populated for the current query, filter, cache epoch, and vault generation.
 * @param {AppBaseState | null | undefined} state Shared workspace state.
 * @param {AppBasePaneRuntime | null} [pane] Optional target window runtime.
 * @returns {boolean}
 */
export function isSearchCacheCurrent(state, pane = null) {
    if (!state || typeof state !== "object") {
        return false;
    }
    const target = pane ?? state;
    const cached = LAST_SEARCH_CACHE_KEY.get(target);
    if (!cached) {
        return false;
    }
    const currentQuery = String((pane ? pane.searchQuery : state.searchQuery) ?? "").trim();
    const currentDirective = (pane ? pane.filterDirective : state.filterDirective) || "all";
    const currentTag = normalizeTagString(pane?.searchTagFilter ?? "");
    const currentCacheEpoch = state.searchCacheEpoch ?? 0;
    return (
        cached.vaultGeneration === state.vaultGeneration &&
        cached.cacheEpoch === currentCacheEpoch &&
        cached.filterDirective === currentDirective &&
        cached.query === currentQuery &&
        (cached.tagFilter ?? "") === currentTag
    );
}

/**
 * Renders cached search results into `paneId`'s Search drawer when fresh, or queries page 1 otherwise.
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
    if (!pane.searchLoading && isSearchCacheCurrent(runtime.state, pane)) {
        renderCachedSearchIntoPane(runtime, controllers, pane);
        return;
    }
    await applySearchAndFilter(runtime, controllers, pane.paneId);
}

/**
 * Scrolls a rendered building block card (or Raw `.nom` block definition line) into view inside `paneId`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} blockId Target block ID.
 * @param {string} [paneId] Target window ID (defaults to focused window).
 */
export function scrollToBlock(runtime, blockId, paneId) {
    const pane = runtime.getPane(paneId);
    const viewport = pane?.viewport;
    if (!blockId || !pane || !viewport) {
        return;
    }
    if (pane.rawMode && viewport.rawNomEditor) {
        scrollRawEditorToBlock(runtime, pane, blockId);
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
 * Locates a Top-Level Block header by `blockId` inside the Raw `.nom` editor, selects it,
 * and scrolls the textarea to that line.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBasePaneRuntime} pane Target window runtime.
 * @param {string} blockId Target block ID.
 */
function scrollRawEditorToBlock(runtime, pane, blockId) {
    const viewport = pane.viewport;
    const textarea = viewport?.rawNomEditor;
    if (!textarea || typeof textarea.value !== "string") {
        return;
    }
    const source = textarea.value;
    const lines = source.split("\n");
    let offset = 0;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        const trimmed = line.trim();
        const tokens = trimmed.split(/\s+/);
        if (tokens.length >= 2 && tokens[1] === blockId) {
            const lineStart = offset;
            const lineEnd = offset + line.length;
            if (typeof textarea.focus === "function") {
                textarea.focus();
            }
            if (typeof textarea.setSelectionRange === "function") {
                textarea.setSelectionRange(lineStart, lineEnd);
            }
            textarea.scrollTop = Math.max(0, (lineIndex - 2) * RAW_EDITOR_LINE_HEIGHT_PX);
            syncRawEditorScroll(viewport);
            return;
        }
        offset += line.length + 1;
    }
    void runtime;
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
        const currentDirective = pane.filterDirective || "all";
        if (currentDirective !== "all" && !validDirectives.has(currentDirective)) {
            pane.filterDirective = "all";
        }
        syncSearchDirectiveFilters(
            documentObject,
            searchElements.filterRow,
            state.activeSchema,
            pane.filterDirective || "all",
            (directive) => {
                pane.filterDirective = directive;
                if (runtime.getFocusedPane() === pane || runtime.windows.size === 1) {
                    state.filterDirective = directive;
                }
                syncSearchFilters(runtime, controllers, pane.paneId);
                void applySearchAndFilter(runtime, controllers, pane.paneId);
                runtime.markSessionStateDirty();
            }
        );
    }
}

/**
 * Toggles headings-only TOC mode in `paneId`'s Blocks outline drawer and marks session state dirty.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string | null} [paneId] Target window ID (defaults to focused window).
 */
export function toggleOutlineHeadingsOnly(runtime, controllers, paneId = null) {
    const pane = runtime.getPane(paneId);
    if (pane === null) {
        return;
    }
    pane.outlineHeadingsOnly = !pane.outlineHeadingsOnly;
    syncOutlineView(runtime, pane);
    runtime.markSessionStateDirty();
    void controllers;
}

/**
 * Refreshes the filtered Quick Switcher candidate list and active selection highlight.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function updateQuickSwitcherList(runtime, controllers) {
    const { elements, state } = runtime;
    if (!elements.quickSwitcher) {
        return;
    }
    const query = elements.quickSwitcher.quickSwitcherInput.value ?? "";
    state.quickSwitcherCandidates = filterQuickSwitcherItems(
        state.allEntities,
        state.vaultFiles,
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
        (candidate, openInNewWindow) => {
            closeQuickSwitcher(runtime);
            openQuickSwitcherCandidate(controllers, candidate, openInNewWindow);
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
    renderBacklinks(backlinksElements.listNode, filtered, (targetId, blockId, openInNewWindow) => {
        controllers.navigation.handleNavigateLink(
            targetId,
            blockId,
            pane.paneId,
            Boolean(openInNewWindow)
        );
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
    renderOutgoingLinks(
        outgoingElements.listNode,
        filtered,
        (targetId, blockId, openInNewWindow) => {
            controllers.navigation.handleNavigateLink(
                targetId,
                blockId,
                pane.paneId,
                Boolean(openInNewWindow)
            );
        }
    );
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
        pane.searchResults ?? runtime.state.searchResults,
        pane.activeDetail?.file.entity.id ?? null,
        (entityId, openInNewWindow) => {
            void controllers.navigation.openEntityById(entityId, null, {
                inNewWindow: openInNewWindow,
                paneId: pane.paneId,
            });
        },
        buildSearchPaginationConfig(runtime, controllers, pane)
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
    const headingsOnly = Boolean(pane.outlineHeadingsOnly);
    if (outlineElements.toggleButton) {
        outlineElements.toggleButton.setAttribute("aria-pressed", String(headingsOnly));
        outlineElements.toggleButton.dataset.active = String(headingsOnly);
    }
    if (outlineElements.filterInput) {
        const placeholder = headingsOnly ? "Filter headings..." : "Filter blocks...";
        outlineElements.filterInput.setAttribute("placeholder", placeholder);
        outlineElements.filterInput.setAttribute("aria-label", placeholder);
    }

    const detail = pane.activeDetail;
    const allBlocks =
        detail === null ? [] : (pane.draftFile?.entity.blocks ?? detail.file.entity.blocks);
    const headingNumbers = computeHeadingNumbers(allBlocks);
    const scopedBlocks = headingsOnly
        ? allBlocks.filter((block) => block.directive === "heading")
        : allBlocks;
    const needle = pane.outlineFilter.trim().toLowerCase();
    const filtered =
        needle.length === 0
            ? scopedBlocks
            : scopedBlocks.filter((block) => {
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
    outlineElements.countNode.textContent = String(scopedBlocks.length);
    if (detail === null) {
        outlineElements.listNode.classList?.toggle("outline-list-toc", headingsOnly);
        if (outlineElements.listNode.dataset) {
            outlineElements.listNode.dataset.outlineMode = headingsOnly ? "headings" : "all";
        }
        outlineElements.listNode.replaceChildren();
        return;
    }
    const emptyMessage =
        headingsOnly && scopedBlocks.length === 0
            ? "No headings in this document."
            : headingsOnly && needle.length > 0
              ? "No matching headings."
              : needle.length > 0
                ? "No matching blocks."
                : "No building blocks yet.";
    renderBlockOutline(
        outlineElements.listNode,
        filtered,
        pane.highlightedBlockId,
        (blockId) => {
            toggleOutlineBlockHighlight(runtime, pane, blockId);
        },
        headingNumbers,
        { emptyMessage, headingsOnly }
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
    const activeView = getActiveWindowView(runtime.state.workspace, pane.paneId);
    if (activeView !== null) {
        activeView.highlightedBlockId = nextBlockId;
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
    if (outlineList) {
        syncBlockOutlineHighlight(outlineList, nextBlockId);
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
