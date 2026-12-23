// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Search panel filtering, Quick Switcher overlay, clipboard copy notices, right-panel inspector
 * views (Backlinks, Outgoing links, Blocks outline), and block scrolling for `app-base`.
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

const MAX_CLIPBOARD_NOTICE_LABEL_LENGTH = 64;
const QUICK_SWITCHER_LIMIT = 14;
export const SEARCH_PAGE_SIZE = 50;

/**
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Queries the first page of the backend entity list using the active Search panel input and directive filter.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function applySearchAndFilter(runtime, controllers) {
    const searchElements = runtime.elements.search;
    if (!searchElements) {
        return;
    }
    const { state } = runtime;
    const capturedGeneration = state.vaultGeneration;
    state.searchRequestSeq = (state.searchRequestSeq ?? 0) + 1;
    const capturedRequestSeq = state.searchRequestSeq;
    state.searchLoading = true;
    try {
        const searchQuery = searchElements.searchInput.value.trim();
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

        const focusedPane = runtime.getFocusedPane();
        renderEntityList(
            searchElements.searchResultsList,
            state.searchResults,
            focusedPane.activeDetail?.file.entity.id ?? null,
            (entityId, openInNewTab) => {
                void controllers.navigation.openEntityById(entityId, null, {
                    inNewTab: openInNewTab,
                });
            },
            buildSearchPaginationConfig(runtime, controllers)
        );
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
 * Loads the next page of Search panel results and appends only newly fetched rows to the list.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {Promise<void>}
 */
export async function loadMoreSearchResults(runtime, controllers) {
    const searchElements = runtime.elements.search;
    const { state } = runtime;
    if (!searchElements || !state.searchHasMore || state.searchLoading) {
        return;
    }
    const capturedGeneration = state.vaultGeneration;
    const capturedRequestSeq = state.searchRequestSeq ?? 0;
    state.searchLoading = true;
    try {
        const searchQuery = searchElements.searchInput.value.trim();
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

        const focusedPane = runtime.getFocusedPane();
        appendEntityListPage(
            searchElements.searchResultsList,
            newlyLoaded,
            focusedPane.activeDetail?.file.entity.id ?? null,
            (entityId, openInNewTab) => {
                void controllers.navigation.openEntityById(entityId, null, {
                    inNewTab: openInNewTab,
                });
            },
            buildSearchPaginationConfig(runtime, controllers)
        );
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
 * Copies a `[[...]]` interlink token to the system clipboard or falls back to displaying it in the status bar.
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
 * Copies plain text to the system clipboard and posts a concise status notice.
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
 * Smoothly scrolls a rendered building block card into view inside `paneId`'s display workspace.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {string} blockId Target block ID.
 * @param {ViewportPaneId} [paneId] Target pane ID (defaults to focused pane).
 */
export function scrollToBlock(runtime, blockId, paneId) {
    const viewport = runtime.getPane(paneId).viewport;
    if (!blockId || !viewport) {
        return;
    }
    const selector = `[data-block-id="${blockId}"]`;
    const targetCard = viewport.displayBlocks.querySelector?.(selector) ?? null;
    if (targetCard && typeof targetCard.scrollIntoView === "function") {
        targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
    }
}

/**
 * Synchronizes all mounted right-panel views (Backlinks, Outgoing links, Blocks outline) to the focused pane.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function syncRightPanelViews(runtime, controllers) {
    const focusedPane = runtime.getFocusedPane();
    syncBacklinksView(runtime, controllers, focusedPane.activeDetail);
    syncOutgoingLinksView(runtime, controllers, focusedPane.activeDetail);
    syncOutlineView(runtime, controllers, focusedPane);
}

/**
 * Synchronizes the dynamic Search directive filter bar from `state.activeSchema`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 */
export function syncSearchFilters(runtime, controllers) {
    const searchElements = runtime.elements.search;
    if (!searchElements?.filterRow) {
        return;
    }
    const { documentObject, state } = runtime;
    const validDirectives = new Set(
        (state.activeSchema?.entityRules ?? []).map((rule) => rule.directive)
    );
    if (state.filterDirective !== "all" && !validDirectives.has(state.filterDirective)) {
        state.filterDirective = "all";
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
 * Updates the right-panel incoming Backlinks list and count badge from the focused pane's entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail | null} detail Focused pane entity detail record.
 */
function syncBacklinksView(runtime, controllers, detail) {
    const backlinksElements = runtime.elements.backlinks;
    if (!backlinksElements) {
        return;
    }
    const allBacklinks = detail?.backlinks ?? [];
    const needle = runtime.state.backlinksFilter.trim().toLowerCase();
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
        controllers.navigation.handleNavigateLink(targetId, blockId);
    });
}

/**
 * Updates the right-panel Outgoing Interlinks list and count badge from the focused pane's entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {EntityDetail | null} detail Focused pane entity detail record.
 */
function syncOutgoingLinksView(runtime, controllers, detail) {
    const outgoingElements = runtime.elements.outgoing;
    if (!outgoingElements) {
        return;
    }
    const allOutgoing = detail?.outgoingLinks ?? [];
    const needle = runtime.state.outgoingFilter.trim().toLowerCase();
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
        controllers.navigation.handleNavigateLink(targetId, blockId);
    });
}

/**
 * Updates the right-panel Blocks Outline list and count badge from the focused pane's entity.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {AppBasePaneRuntime} focusedPane Currently focused viewport pane.
 */
function syncOutlineView(runtime, controllers, focusedPane) {
    const outlineElements = runtime.elements.outline;
    if (!outlineElements) {
        return;
    }
    const detail = focusedPane.activeDetail;
    const allBlocks =
        detail === null
            ? []
            : (focusedPane.draftFile?.entity.blocks ?? detail.file.entity.blocks);
    const headingNumbers = computeHeadingNumbers(allBlocks);
    const needle = runtime.state.outlineFilter.trim().toLowerCase();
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
        focusedPane.highlightedBlockId,
        (blockId) => {
            toggleOutlineBlockHighlight(runtime, controllers, blockId);
        },
        headingNumbers
    );
}

/**
 * Toggles the focused pane viewport and outline highlight for `blockId`, scrolling into view on select.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @param {string} blockId Target building block ID.
 */
function toggleOutlineBlockHighlight(runtime, controllers, blockId) {
    const focusedPane = runtime.getFocusedPane();
    const nextBlockId = focusedPane.highlightedBlockId === blockId ? null : blockId;
    focusedPane.highlightedBlockId = nextBlockId;
    const activeTab = getActiveTab(runtime.state.workspace, focusedPane.paneId);
    if (activeTab !== null) {
        activeTab.highlightedBlockId = nextBlockId;
    }
    controllers.renderer.renderActiveWorkspace(focusedPane.paneId);
    if (nextBlockId !== null) {
        scrollToBlock(runtime, nextBlockId, focusedPane.paneId);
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
