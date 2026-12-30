// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive controller for the `app-docs` Left drawer `Bookmarks` (hierarchical `group/subgroup`,
 * persisted per vault in `vault_shared` settings) and `Tags` (`tag1/subtag` hierarchy with
 * rolled-up deduplicated counts and Search prefix filtering) views.
 */

import {
    BOOKMARK_GROUPS_CONFIG_KEY,
    BOOKMARKS_CONFIG_KEY,
    buildBookmarkTree,
    canSerializeBookmarksStore,
    collectBookmarkGroupPaths,
    collectBookmarkTreeGroupPaths,
    createBookmarkGroup,
    createEmptyBookmarksStore,
    deleteBookmarkGroup,
    deserializeBookmarksSettingsRecords,
    findBookmarkItem,
    normalizeBookmarkGroupPath,
    removeBookmarkItem,
    renameBookmarkGroup,
    rewriteBookmarksForFileMove,
    rewriteBookmarksForFolderRename,
    serializeBookmarksSettingsRecords,
    upsertBookmarkItem,
} from "./bookmarks_model.js";
import {
    mountBookmarkEditDialog,
    mountDeleteBookmarkGroupDialog,
    renderBookmarksTree,
    renderTagsTree,
} from "./bookmarks_tags_views.js";
import {
    buildHierarchicalTagTree,
    getCachedTagTree,
    getCachedTagTreeKeys,
    normalizeTagString,
} from "./tags_model.js";
import { addListener } from "./workspace_bindings.js";
import {
    focusAndPlaceCaret,
    formatErrorMessage,
    normalizeVaultRelativePath,
    uncollapseAncestorFolders,
} from "./workspace_helpers.js";

/**
 * @typedef {import("./bookmarks_model.js").BookmarkTargetKind} BookmarkTargetKind
 * @typedef {import("./workspace_types.js").AppBaseBookmarksTagsController} AppBaseBookmarksTagsController
 * @typedef {import("./workspace_types.js").AppBaseControllers} AppBaseControllers
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Creates the Bookmarks and Tags drawer controller for an active `app-docs` workspace instance.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseControllers} controllers Cross-controller registry.
 * @returns {AppBaseBookmarksTagsController}
 */
export function createBookmarksTagsController(runtime, controllers) {
    const bookmarksReadOptions = Object.freeze({ view: "vault_shared" });
    const bookmarksWriteOptions = Object.freeze({ bucket: "vault_shared" });

    let bookmarkMutationSeq = 0;
    let bookmarkSaveTail = Promise.resolve();
    let inFlightLocalWrites = 0;
    let vaultFileTagsLoadSeq = 0;
    let vaultFileTagsInFlight = 0;
    /** @type {Map<string, VaultFileTagSummary | null>} */
    const inFlightTagOverrides = new Map();
    /** @type {import("./bookmarks_model.js").BookmarkTreeRoot | null} */
    let cachedBookmarkTree = null;
    /** @type {import("./bookmarks_model.js").BookmarksStore | null} */
    let cachedBookmarkStoreRef = null;
    let cachedBookmarkCatalogVersion = -1;
    let cachedBookmarkEntitiesLength = -1;
    /** @type {Array<EntitySummary> | null} */
    let cachedBookmarkEntitiesRef = null;
    /** @type {Map<string, EntitySummary> | null} */
    let cachedBookmarkEntityLookupRef = null;
    let cachedBookmarkFilesLength = -1;
    /** @type {Array<VaultFileEntry> | null} */
    let cachedBookmarkFilesRef = null;
    let cachedBookmarkFoldersLength = -1;
    /** @type {Array<string> | null} */
    let cachedBookmarkFoldersRef = null;
    /** @type {WeakMap<AppBasePaneRuntime, { baseTree: import("./bookmarks_model.js").BookmarkTreeRoot, filterQuery: string, tree: import("./bookmarks_model.js").BookmarkTreeRoot }>} */
    const filteredBookmarkCache = new WeakMap();
    /** @type {WeakMap<AppBasePaneRuntime, { baseTree: import("./tags_model.js").TagTreeRoot, filterQuery: string, tree: import("./tags_model.js").TagTreeRoot }>} */
    const filteredTagCache = new WeakMap();

    const closeBookmarkDialog = () => {
        if (runtime.bookmarkDialogHandle !== null && runtime.bookmarkDialogHandle !== undefined) {
            const handle = runtime.bookmarkDialogHandle;
            runtime.bookmarkDialogHandle = null;
            handle.close();
        }
    };

    const getCatalog = () => ({
        entityLookup: runtime.state.entityLookup,
        vaultFiles: runtime.state.vaultFiles,
        vaultFolders: runtime.state.vaultFolders,
    });

    const getCachedUnfilteredBookmarkTree = () => {
        const { state } = runtime;
        const catalogVersion = state.bookmarksCatalogVersion ?? 0;
        const entitiesLength = Array.isArray(state.allEntities) ? state.allEntities.length : 0;
        const filesLength = Array.isArray(state.vaultFiles) ? state.vaultFiles.length : 0;
        const foldersLength = Array.isArray(state.vaultFolders) ? state.vaultFolders.length : 0;
        if (
            cachedBookmarkTree !== null &&
            cachedBookmarkStoreRef === state.bookmarks &&
            cachedBookmarkCatalogVersion === catalogVersion &&
            cachedBookmarkEntitiesRef === state.allEntities &&
            cachedBookmarkEntitiesLength === entitiesLength &&
            cachedBookmarkEntityLookupRef === state.entityLookup &&
            cachedBookmarkFilesRef === state.vaultFiles &&
            cachedBookmarkFilesLength === filesLength &&
            cachedBookmarkFoldersRef === state.vaultFolders &&
            cachedBookmarkFoldersLength === foldersLength
        ) {
            return cachedBookmarkTree;
        }
        cachedBookmarkTree = buildBookmarkTree(state.bookmarks, getCatalog(), "");
        cachedBookmarkStoreRef = state.bookmarks;
        cachedBookmarkCatalogVersion = catalogVersion;
        cachedBookmarkEntitiesRef = state.allEntities;
        cachedBookmarkEntitiesLength = entitiesLength;
        cachedBookmarkEntityLookupRef = state.entityLookup;
        cachedBookmarkFilesRef = state.vaultFiles;
        cachedBookmarkFilesLength = filesLength;
        cachedBookmarkFoldersRef = state.vaultFolders;
        cachedBookmarkFoldersLength = foldersLength;
        return cachedBookmarkTree;
    };

    const persistBookmarks = () => {
        const { settingsApi, state } = runtime;
        if (
            typeof settingsApi?.setBatch !== "function" &&
            typeof settingsApi?.set !== "function" &&
            typeof settingsApi?.remove !== "function"
        ) {
            return Promise.resolve();
        }
        const capturedGeneration = state.vaultGeneration;
        const snapshot = {
            groups: [...state.bookmarks.groups],
            items: state.bookmarks.items.map((entry) => ({ ...entry })),
        };
        const task = bookmarkSaveTail.then(async () => {
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            const { bookmarkGroups, bookmarks } = serializeBookmarksSettingsRecords(snapshot);
            inFlightLocalWrites += 1;
            try {
                if (typeof settingsApi.setBatch === "function") {
                    /** @type {Array<SettingsBatchEntry>} */
                    const batchEntries = [
                        bookmarks === null
                            ? { key: BOOKMARKS_CONFIG_KEY, remove: true }
                            : { key: BOOKMARKS_CONFIG_KEY, value: bookmarks },
                        bookmarkGroups === null
                            ? { key: BOOKMARK_GROUPS_CONFIG_KEY, remove: true }
                            : { key: BOOKMARK_GROUPS_CONFIG_KEY, value: bookmarkGroups },
                    ];
                    await settingsApi.setBatch(batchEntries, bookmarksWriteOptions);
                } else {
                    if (bookmarks === null) {
                        if (typeof settingsApi.remove === "function") {
                            await settingsApi.remove(BOOKMARKS_CONFIG_KEY, bookmarksWriteOptions);
                        }
                    } else if (typeof settingsApi.set === "function") {
                        await settingsApi.set(
                            BOOKMARKS_CONFIG_KEY,
                            bookmarks,
                            bookmarksWriteOptions
                        );
                    }
                    if (bookmarkGroups === null) {
                        if (typeof settingsApi.remove === "function") {
                            await settingsApi.remove(
                                BOOKMARK_GROUPS_CONFIG_KEY,
                                bookmarksWriteOptions
                            );
                        }
                    } else if (typeof settingsApi.set === "function") {
                        await settingsApi.set(
                            BOOKMARK_GROUPS_CONFIG_KEY,
                            bookmarkGroups,
                            bookmarksWriteOptions
                        );
                    }
                }
            } catch (error) {
                if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
                    controllers.save?.setNotice?.(formatErrorMessage(error), "error");
                }
            } finally {
                inFlightLocalWrites = Math.max(0, inFlightLocalWrites - 1);
            }
        });
        bookmarkSaveTail = task.catch(() => {});
        return task;
    };

    const commitBookmarksStore = (nextStore, persist = true) => {
        if (!canSerializeBookmarksStore(nextStore)) {
            controllers.save?.setNotice?.(
                "Bookmarks storage limit reached. Remove older bookmarks or shorten labels before saving.",
                "error"
            );
            return false;
        }
        runtime.state.bookmarks = nextStore;
        bookmarkMutationSeq += 1;
        renderBookmarksDrawers();
        syncHeaderBookmarkButton();
        if (persist) {
            void persistBookmarks();
        }
        return true;
    };

    const loadBookmarksFromConfig = async (options = {}) => {
        const { settingsApi, state } = runtime;
        if (options.ignoreWhileSaving && inFlightLocalWrites > 0) {
            return;
        }
        const capturedGeneration = state.vaultGeneration;
        const capturedSeq = bookmarkMutationSeq;
        if (
            typeof settingsApi?.getAll !== "function" &&
            typeof settingsApi?.get !== "function"
        ) {
            renderBookmarksDrawers();
            syncHeaderBookmarkButton();
            return;
        }
        try {
            let rawBookmarks = null;
            let rawGroups = null;
            if (typeof settingsApi.getAll === "function") {
                const entries = await settingsApi.getAll(bookmarksReadOptions);
                if (entries && typeof entries === "object" && !Array.isArray(entries)) {
                    rawBookmarks = Object.hasOwn(entries, BOOKMARKS_CONFIG_KEY)
                        ? entries[BOOKMARKS_CONFIG_KEY]
                        : null;
                    rawGroups = Object.hasOwn(entries, BOOKMARK_GROUPS_CONFIG_KEY)
                        ? entries[BOOKMARK_GROUPS_CONFIG_KEY]
                        : null;
                }
            } else {
                const [fetchedBookmarks, fetchedGroups] = await Promise.all([
                    settingsApi.get(BOOKMARKS_CONFIG_KEY, bookmarksReadOptions),
                    settingsApi.get(BOOKMARK_GROUPS_CONFIG_KEY, bookmarksReadOptions),
                ]);
                rawBookmarks = fetchedBookmarks ?? null;
                rawGroups = fetchedGroups ?? null;
            }
            if (
                runtime.disposed ||
                state.vaultGeneration !== capturedGeneration ||
                bookmarkMutationSeq !== capturedSeq
            ) {
                return;
            }
            state.bookmarks = deserializeBookmarksSettingsRecords(rawBookmarks, rawGroups);
            renderBookmarksDrawers();
            syncHeaderBookmarkButton();
        } catch {
            if (
                !runtime.disposed &&
                state.vaultGeneration === capturedGeneration &&
                bookmarkMutationSeq === capturedSeq
            ) {
                state.bookmarks = createEmptyBookmarksStore();
                renderBookmarksDrawers();
                syncHeaderBookmarkButton();
            }
        }
    };

    const loadVaultFileTags = async () => {
        const { filesApi, state } = runtime;
        if (typeof filesApi?.listVaultFileTags !== "function") {
            return;
        }
        const capturedGeneration = state.vaultGeneration;
        vaultFileTagsLoadSeq += 1;
        const capturedLoadSeq = vaultFileTagsLoadSeq;
        if (vaultFileTagsInFlight === 0) {
            inFlightTagOverrides.clear();
        }
        vaultFileTagsInFlight += 1;
        try {
            const listed = await filesApi.listVaultFileTags({});
            if (
                runtime.disposed ||
                state.vaultGeneration !== capturedGeneration ||
                capturedLoadSeq !== vaultFileTagsLoadSeq
            ) {
                return;
            }
            /** @type {Map<string, VaultFileTagSummary>} */
            const mergedByPath = new Map();
            for (const entry of Array.isArray(listed?.files) ? listed.files : []) {
                const normalized = normalizeVaultRelativePath(entry?.relativePath);
                if (normalized.length > 0 && Array.isArray(entry?.tags) && entry.tags.length > 0) {
                    mergedByPath.set(normalized, {
                        relativePath: normalized,
                        sidecarPath:
                            typeof entry.sidecarPath === "string" && entry.sidecarPath.length > 0
                                ? entry.sidecarPath
                                : null,
                        source: entry.source,
                        tags: entry.tags,
                    });
                }
            }
            for (const [overridePath, overrideValue] of inFlightTagOverrides.entries()) {
                if (overrideValue === null || overrideValue.tags.length === 0) {
                    mergedByPath.delete(overridePath);
                } else {
                    mergedByPath.set(overridePath, overrideValue);
                }
            }
            state.vaultFileTags = [...mergedByPath.values()];
            state.tagsVersion = (state.tagsVersion ?? 0) + 1;
            renderTagsDrawers();
        } catch {
            // Preserve existing tag tree when optional vault-file tag listing fails transiently.
        } finally {
            vaultFileTagsInFlight = Math.max(0, vaultFileTagsInFlight - 1);
            if (vaultFileTagsInFlight === 0) {
                inFlightTagOverrides.clear();
            }
        }
    };

    const recordVaultFileTagsOverride = (relativePath, summary) => {
        if (vaultFileTagsInFlight === 0) {
            return;
        }
        const normalized = normalizeVaultRelativePath(relativePath);
        if (normalized.length === 0) {
            return;
        }
        inFlightTagOverrides.set(normalized, summary);
    };

    const resetForVaultClose = () => {
        closeBookmarkDialog();
        runtime.state.bookmarks = createEmptyBookmarksStore();
        runtime.state.vaultFileTags = [];
        runtime.state.collapsedBookmarkGroups.clear();
        runtime.state.collapsedTagKeys.clear();
        runtime.state.bookmarksCatalogVersion = (runtime.state.bookmarksCatalogVersion ?? 0) + 1;
        runtime.state.tagsVersion = (runtime.state.tagsVersion ?? 0) + 1;
        cachedBookmarkTree = null;
        bookmarkMutationSeq += 1;
        vaultFileTagsLoadSeq += 1;
        inFlightTagOverrides.clear();
        for (const pane of runtime.getVisiblePanes()) {
            pane.bookmarksFilter = "";
            pane.tagsFilter = "";
            if (pane.drawers.bookmarks?.filterInput) {
                pane.drawers.bookmarks.filterInput.value = "";
            }
            if (pane.drawers.tags?.filterInput) {
                pane.drawers.tags.filterInput.value = "";
            }
        }
        renderBookmarksDrawers(null, { includeHidden: true });
        renderTagsDrawers(null, { includeHidden: true });
        syncHeaderBookmarkButton();
    };

    const isTargetBookmarked = (kind, target) =>
        findBookmarkItem(runtime.state.bookmarks, kind, target) !== null;

    const syncHeaderBookmarkButton = (paneId = null) => {
        for (const pane of resolveTargetPanes(runtime, paneId)) {
            const button = pane?.viewport?.bookmarkToggleButton ?? null;
            if (!button) {
                continue;
            }
            const activeTarget = resolveActivePaneTarget(pane);
            if (activeTarget === null) {
                button.hidden = true;
                button.setAttribute("aria-pressed", "false");
                continue;
            }
            const bookmarked = isTargetBookmarked(activeTarget.kind, activeTarget.target);
            const label = bookmarked ? "Edit bookmark" : "Add to bookmarks";
            button.hidden = false;
            button.setAttribute("aria-pressed", String(bookmarked));
            button.setAttribute("aria-label", label);
            button.title = label;
        }
    };

    const renderBookmarksDrawers = (paneId = null, options = {}) => {
        const includeHidden = Boolean(options?.includeHidden);
        const mountedPanes = resolveTargetPanes(runtime, paneId).filter(
            (pane) =>
                pane?.drawers?.bookmarks !== null &&
                pane?.drawers?.bookmarks !== undefined &&
                (includeHidden || pane.drawerContainers?.bookmarks?.hidden !== true)
        );
        if (mountedPanes.length === 0) {
            return;
        }
        const { state } = runtime;
        const unfilteredTree = getCachedUnfilteredBookmarkTree();
        for (const pane of mountedPanes) {
            const elements = pane.drawers.bookmarks;
            const filterQuery = pane.bookmarksFilter ?? "";
            const trimmedFilter = filterQuery.trim();
            let tree = unfilteredTree;
            if (trimmedFilter.length > 0) {
                const cachedFiltered = filteredBookmarkCache.get(pane);
                if (
                    cachedFiltered &&
                    cachedFiltered.baseTree === unfilteredTree &&
                    cachedFiltered.filterQuery === trimmedFilter
                ) {
                    tree = cachedFiltered.tree;
                } else {
                    tree = buildBookmarkTree(state.bookmarks, getCatalog(), trimmedFilter);
                    filteredBookmarkCache.set(pane, {
                        baseTree: unfilteredTree,
                        filterQuery: trimmedFilter,
                        tree,
                    });
                }
            }
            renderBookmarksTree(
                elements.treeList,
                tree,
                {
                    activeEntityId: pane.activeDetail?.file.entity.id ?? null,
                    activeVaultFilePath:
                        pane.activeVaultFile?.relativePath ??
                        pane.activeInvalidNom?.relativePath ??
                        null,
                    collapsedGroups: state.collapsedBookmarkGroups,
                    filterQuery,
                    scrollContainer: elements.treeScroll,
                },
                {
                    onOpenItem: (item, openInNewWindow) => {
                        void openBookmarkTarget(item, openInNewWindow, pane.paneId);
                    },
                    onToggleGroup: (groupPath) => {
                        toggleGroupCollapsed(groupPath);
                    },
                }
            );
        }
    };

    const renderTagsDrawers = (paneId = null, options = {}) => {
        const includeHidden = Boolean(options?.includeHidden);
        const mountedPanes = resolveTargetPanes(runtime, paneId).filter(
            (pane) =>
                pane?.drawers?.tags !== null &&
                pane?.drawers?.tags !== undefined &&
                (includeHidden || pane.drawerContainers?.tags?.hidden !== true)
        );
        if (mountedPanes.length === 0) {
            return;
        }
        const { shell, state } = runtime;
        const sortBy = state.tagSortBy === "count" ? "count" : "name";
        const unfilteredTree = getCachedTagTree(state, sortBy);
        for (const pane of mountedPanes) {
            const elements = pane.drawers.tags;
            const filterQuery = pane.tagsFilter ?? "";
            const trimmedFilter = filterQuery.trim();
            let tree = unfilteredTree;
            if (trimmedFilter.length > 0) {
                const cachedFiltered = filteredTagCache.get(pane);
                if (
                    cachedFiltered &&
                    cachedFiltered.baseTree === unfilteredTree &&
                    cachedFiltered.filterQuery === trimmedFilter
                ) {
                    tree = cachedFiltered.tree;
                } else {
                    tree = buildHierarchicalTagTree(state.allEntities, {
                        filterQuery: trimmedFilter,
                        sortBy,
                        taggedFiles: state.vaultFileTags,
                    });
                    filteredTagCache.set(pane, {
                        baseTree: unfilteredTree,
                        filterQuery: trimmedFilter,
                        tree,
                    });
                }
            }
            if (elements.countPill) {
                elements.countPill.textContent = String(tree.totalTagCount);
            }
            if (elements.sortButton) {
                elements.sortButton.textContent = sortBy === "count" ? "Count" : "Name";
                elements.sortButton.dataset.sortBy = sortBy;
            }
            renderTagsTree(
                elements.treeList,
                tree,
                {
                    activeEntityId: pane.activeDetail?.file.entity.id ?? null,
                    activeVaultFilePath:
                        pane.activeVaultFile?.relativePath ??
                        pane.activeInvalidNom?.relativePath ??
                        null,
                    collapsedTags: state.collapsedTagKeys,
                    createIcon: shell.createIcon,
                    filterQuery,
                    scrollContainer: elements.treeScroll,
                },
                {
                    onFilterTagInSearch: (tagPath) => {
                        openTagInSearch(tagPath, pane.paneId);
                    },
                    onSelectEntity: (entityId, openInNewWindow) => {
                        void controllers.navigation.openEntityById(entityId, null, {
                            inNewWindow: openInNewWindow,
                            paneId: pane.paneId,
                        });
                    },
                    onSelectVaultFile: (relativePath, openInNewWindow) => {
                        void controllers.navigation.openVaultFileByPath(relativePath, {
                            inNewWindow: openInNewWindow,
                            paneId: pane.paneId,
                        });
                    },
                    onToggleTag: (tagKey) => {
                        toggleTagCollapsed(tagKey);
                    },
                }
            );
        }
    };

    const openBookmarksDrawer = (paneId) => {
        const pane = runtime.getPane(paneId);
        if (!pane) {
            return;
        }
        pane.windowShell?.setDrawerOpen("left", true);
        pane.windowShell?.activateDrawerView("left", "bookmarks");
        renderBookmarksDrawers(pane.paneId);
    };

    const openTagsDrawer = (paneId) => {
        const pane = runtime.getPane(paneId);
        if (!pane) {
            return;
        }
        pane.windowShell?.setDrawerOpen("left", true);
        pane.windowShell?.activateDrawerView("left", "tags");
        renderTagsDrawers(pane.paneId);
    };

    const revealFolderInFiles = (folderPath, paneId) => {
        const normalized = normalizeVaultRelativePath(folderPath);
        const pane = runtime.getPane(paneId);
        if (normalized.length === 0 || !pane) {
            return;
        }
        uncollapseAncestorFolders(runtime.state.collapsedFolders, `${normalized}/placeholder.nom`);
        runtime.state.collapsedFolders.delete(normalized);
        pane.windowShell?.setDrawerOpen("left", true);
        pane.windowShell?.activateDrawerView("left", "files");
        controllers.explorer.renderFileTree(pane.paneId);
    };

    const openBookmarkTarget = async (item, openInNewWindow = false, paneId) => {
        if (!item || typeof item.target !== "string" || item.target.length === 0) {
            return;
        }
        const { state } = runtime;
        if (item.kind === "entity") {
            if (!state.entityLookup.has(item.target)) {
                controllers.save?.setNotice?.(
                    "Bookmarked document is missing from this vault.",
                    "warn"
                );
                return;
            }
            await controllers.navigation.openEntityById(item.target, null, {
                inNewWindow: Boolean(openInNewWindow),
                paneId,
            });
            return;
        }
        if (item.kind === "file") {
            const exists = state.vaultFiles.some(
                (entry) => normalizeVaultRelativePath(entry?.relativePath) === item.target
            );
            if (!exists) {
                controllers.save?.setNotice?.(
                    `Bookmarked file ${item.target} is missing from this vault.`,
                    "warn"
                );
                return;
            }
            await controllers.navigation.openVaultFileByPath(item.target, {
                inNewWindow: Boolean(openInNewWindow),
                paneId,
            });
            return;
        }
        if (item.kind === "folder") {
            if (!folderExistsInCatalog(state, item.target)) {
                controllers.save?.setNotice?.(
                    `Bookmarked folder ${item.target} is missing from this vault.`,
                    "warn"
                );
                return;
            }
            revealFolderInFiles(item.target, paneId);
        }
    };

    const removeBookmark = (kind, target) => {
        const result = removeBookmarkItem(runtime.state.bookmarks, kind, target);
        if (!result.changed) {
            return;
        }
        commitBookmarksStore(result.store, true);
        controllers.save?.setNotice?.("Removed bookmark.", "info");
    };

    const openBookmarkDialog = (targetSpec) => {
        if (!targetSpec || typeof targetSpec.target !== "string" || targetSpec.target.length === 0) {
            return;
        }
        const { shell, state } = runtime;
        const existing = findBookmarkItem(state.bookmarks, targetSpec.kind, targetSpec.target);
        const displayTitle = resolveTargetDisplayTitle(state, targetSpec);

        if (typeof shell.showDialog !== "function") {
            const outcome = upsertBookmarkItem(state.bookmarks, {
                group: existing?.group ?? "",
                kind: targetSpec.kind,
                label: existing?.label ?? null,
                target: targetSpec.target,
            });
            if (outcome.changed) {
                commitBookmarksStore(outcome.store, true);
                controllers.save?.setNotice?.(`Bookmarked "${displayTitle}".`, "success");
            }
            return;
        }

        closeBookmarkDialog();
        const capturedGeneration = state.vaultGeneration;
        runtime.bookmarkDialogHandle = shell.showDialog({
            body: (dialogBody) => {
                const cleanup = mountBookmarkEditDialog(
                    dialogBody,
                    {
                        displayTitle,
                        existingGroup: existing?.group ?? "",
                        existingGroups: collectBookmarkGroupPaths(state.bookmarks),
                        existingLabel: existing?.label ?? null,
                        isEdit: existing !== null,
                    },
                    {
                        onCancel: closeBookmarkDialog,
                        onRemove: () => {
                            closeBookmarkDialog();
                            if (!runtime.disposed && state.vaultGeneration === capturedGeneration) {
                                removeBookmark(targetSpec.kind, targetSpec.target);
                            }
                        },
                        onSave: ({ group, label }) => {
                            closeBookmarkDialog();
                            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                                return;
                            }
                            const outcome = upsertBookmarkItem(state.bookmarks, {
                                group,
                                kind: targetSpec.kind,
                                label,
                                target: targetSpec.target,
                            });
                            if (group.length > 0) {
                                uncollapseBookmarkGroupAncestors(
                                    state.collapsedBookmarkGroups,
                                    group
                                );
                            }
                            if (outcome.changed) {
                                commitBookmarksStore(outcome.store, true);
                                controllers.save?.setNotice?.(
                                    group.length > 0
                                        ? `Bookmarked "${displayTitle}" in ${group}.`
                                        : `Bookmarked "${displayTitle}".`,
                                    "success"
                                );
                            } else if (outcome.item === null) {
                                controllers.save?.setNotice?.(
                                    "Could not save bookmark (bookmark limit reached or invalid target).",
                                    "error"
                                );
                            }
                        },
                    }
                );
                return () => {
                    cleanup();
                    runtime.bookmarkDialogHandle = null;
                };
            },
            title: existing ? "Edit bookmark" : "Add to bookmarks",
            width: "sm",
        });
    };

    const openBookmarkDialogForActiveView = (paneId) => {
        const target = resolveActivePaneTarget(runtime.getPane(paneId));
        if (target === null) {
            controllers.save?.setNotice?.("Open a document or file first to bookmark it.", "info");
            return;
        }
        openBookmarkDialog(target);
    };

    const createGroupFromInput = (rawGroupPath, paneId) => {
        const { state } = runtime;
        const normalized = normalizeBookmarkGroupPath(rawGroupPath);
        if (normalized.length === 0) {
            controllers.save?.setNotice?.(
                "Enter a valid bookmark group path (for example Work/Q4).",
                "error"
            );
            return false;
        }
        const outcome = createBookmarkGroup(state.bookmarks, normalized);
        const drawerElements = runtime.getPane(paneId)?.drawers?.bookmarks ?? null;
        if (drawerElements) {
            drawerElements.createGroupInput.value = "";
            drawerElements.createGroupDrawer.hidden = true;
            drawerElements.newGroupButton.setAttribute("aria-expanded", "false");
        }
        uncollapseBookmarkGroupAncestors(state.collapsedBookmarkGroups, normalized);
        if (outcome.changed) {
            commitBookmarksStore(outcome.store, true);
            controllers.save?.setNotice?.(`Created bookmark group ${normalized}.`, "success");
            return true;
        }
        renderBookmarksDrawers();
        return false;
    };

    const promptCreateSubgroup = async (parentGroupPath, paneId) => {
        const normalizedParent = normalizeBookmarkGroupPath(parentGroupPath);
        if (typeof runtime.shell.showPrompt !== "function") {
            return;
        }
        const capturedGeneration = runtime.state.vaultGeneration;
        const entered = await runtime.shell.showPrompt({
            confirmLabel: "Create group",
            defaultValue: normalizedParent.length > 0 ? `${normalizedParent}/` : "",
            label: "Group path (use / for nested subgroups)",
            placeholder: "Work/Q4",
            title:
                normalizedParent.length > 0
                    ? `New subgroup in "${normalizedParent}"`
                    : "New bookmark group",
        });
        if (
            entered === null ||
            entered === undefined ||
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration
        ) {
            return;
        }
        createGroupFromInput(entered, paneId);
    };

    const promptRenameGroup = async (groupPath) => {
        const normalized = normalizeBookmarkGroupPath(groupPath);
        if (normalized.length === 0 || typeof runtime.shell.showPrompt !== "function") {
            return;
        }
        const capturedGeneration = runtime.state.vaultGeneration;
        const entered = await runtime.shell.showPrompt({
            confirmLabel: "Rename",
            defaultValue: normalized,
            label: "New group path",
            placeholder: "Work/Q4",
            title: `Rename bookmark group "${normalized}"`,
        });
        if (
            entered === null ||
            entered === undefined ||
            runtime.disposed ||
            runtime.state.vaultGeneration !== capturedGeneration
        ) {
            return;
        }
        const nextNormalized = normalizeBookmarkGroupPath(entered);
        if (nextNormalized.length === 0) {
            controllers.save?.setNotice?.("Enter a valid bookmark group path.", "error");
            return;
        }
        const outcome = renameBookmarkGroup(runtime.state.bookmarks, normalized, nextNormalized);
        if (!outcome.changed) {
            if (typeof outcome.error === "string" && outcome.error.length > 0) {
                controllers.save?.setNotice?.(outcome.error, "error");
            }
            return;
        }
        if (!commitBookmarksStore(outcome.store, true)) {
            return;
        }
        remapCollapsedBookmarkGroups(
            runtime.state.collapsedBookmarkGroups,
            normalized,
            nextNormalized
        );
        renderBookmarksDrawers();
        controllers.save?.setNotice?.(
            `Renamed bookmark group to ${outcome.groupPath}.`,
            "success"
        );
    };

    const promptDeleteGroup = async (groupPath) => {
        const normalized = normalizeBookmarkGroupPath(groupPath);
        if (normalized.length === 0) {
            return;
        }
        const { shell, state } = runtime;
        const capturedGeneration = state.vaultGeneration;
        const containedCount = state.bookmarks.items.filter(
            (item) => item.group === normalized || item.group.startsWith(`${normalized}/`)
        ).length;

        const applyGroupDelete = (mode) => {
            if (runtime.disposed || state.vaultGeneration !== capturedGeneration) {
                return;
            }
            const outcome = deleteBookmarkGroup(state.bookmarks, normalized, mode);
            if (outcome.changed) {
                pruneCollapsedBookmarkGroups(state.collapsedBookmarkGroups, normalized);
                commitBookmarksStore(outcome.store, true);
                controllers.save?.setNotice?.(`Deleted bookmark group ${normalized}.`, "info");
            }
        };

        if (containedCount === 0) {
            if (typeof shell.showConfirm === "function") {
                const confirmed = await shell.showConfirm({
                    body: `Delete empty bookmark group "${normalized}"?`,
                    confirmDanger: true,
                    confirmLabel: "Delete group",
                    title: "Delete bookmark group",
                });
                if (!confirmed) {
                    return;
                }
            }
            applyGroupDelete("keep_items");
            return;
        }

        if (typeof shell.showDialog !== "function") {
            applyGroupDelete("keep_items");
            return;
        }

        closeBookmarkDialog();
        runtime.bookmarkDialogHandle = shell.showDialog({
            body: (dialogBody) => {
                const cleanup = mountDeleteBookmarkGroupDialog(
                    dialogBody,
                    { containedCount, groupPath: normalized },
                    {
                        onCancel: closeBookmarkDialog,
                        onDelete: (mode) => {
                            closeBookmarkDialog();
                            applyGroupDelete(mode);
                        },
                    }
                );
                return () => {
                    cleanup();
                    runtime.bookmarkDialogHandle = null;
                };
            },
            title: "Delete bookmark group",
            width: "sm",
        });
    };

    const toggleGroupCollapsed = (groupPath) => {
        const { collapsedBookmarkGroups } = runtime.state;
        if (collapsedBookmarkGroups.has(groupPath)) {
            collapsedBookmarkGroups.delete(groupPath);
        } else {
            collapsedBookmarkGroups.add(groupPath);
        }
        renderBookmarksDrawers();
    };

    const toggleCollapseAllGroups = () => {
        const { state } = runtime;
        const tree = getCachedUnfilteredBookmarkTree();
        const allGroups = collectBookmarkTreeGroupPaths(tree);
        const allCollapsed =
            allGroups.length > 0 &&
            allGroups.every((groupPath) => state.collapsedBookmarkGroups.has(groupPath));
        state.collapsedBookmarkGroups.clear();
        if (!allCollapsed) {
            for (const groupPath of allGroups) {
                state.collapsedBookmarkGroups.add(groupPath);
            }
        }
        renderBookmarksDrawers();
    };

    const toggleTagCollapsed = (tagKey) => {
        const { collapsedTagKeys } = runtime.state;
        if (collapsedTagKeys.has(tagKey)) {
            collapsedTagKeys.delete(tagKey);
        } else {
            collapsedTagKeys.add(tagKey);
        }
        renderTagsDrawers();
    };

    const toggleCollapseAllTags = () => {
        const { state } = runtime;
        const allKeys = getCachedTagTreeKeys(state);
        const allCollapsed =
            allKeys.length > 0 && allKeys.every((key) => state.collapsedTagKeys.has(key));
        state.collapsedTagKeys.clear();
        if (!allCollapsed) {
            for (const key of allKeys) {
                state.collapsedTagKeys.add(key);
            }
        }
        renderTagsDrawers();
    };

    const toggleTagSort = () => {
        runtime.state.tagSortBy = runtime.state.tagSortBy === "count" ? "name" : "count";
        renderTagsDrawers();
    };

    const openTagInSearch = (rawTagPath, paneId) => {
        const normalized = normalizeTagString(rawTagPath);
        const pane = runtime.getPane(paneId);
        if (normalized.length === 0 || pane === null) {
            return;
        }
        pane.searchTagFilter = normalized;
        pane.windowShell?.setDrawerOpen("left", true);
        pane.windowShell?.activateDrawerView("left", "search");
        if (pane.drawers.search?.tagFilterInput) {
            pane.drawers.search.tagFilterInput.value = normalized;
        }
        void controllers.explorer.applySearchAndFilter(pane.paneId);
    };

    const handleFileMoved = (oldRelativePath, newRelativePath) => {
        const outcome = rewriteBookmarksForFileMove(
            runtime.state.bookmarks,
            oldRelativePath,
            newRelativePath
        );
        if (outcome.changed) {
            commitBookmarksStore(outcome.store, true);
        }
    };

    const handleFolderRenamed = (oldFolderPath, newFolderPath) => {
        const outcome = rewriteBookmarksForFolderRename(
            runtime.state.bookmarks,
            oldFolderPath,
            newFolderPath
        );
        if (outcome.changed) {
            commitBookmarksStore(outcome.store, true);
        }
    };

    const bindBookmarksPaneListeners = (pane, disposers) => {
        const elements = pane?.drawers?.bookmarks ?? null;
        if (!elements) {
            return;
        }
        const paneId = pane.paneId;
        addListener(
            elements.bookmarkActiveButton,
            "click",
            () => openBookmarkDialogForActiveView(paneId),
            disposers
        );
        addListener(
            elements.newGroupButton,
            "click",
            () => {
                const nextHidden = !elements.createGroupDrawer.hidden;
                elements.createGroupDrawer.hidden = nextHidden;
                elements.newGroupButton.setAttribute("aria-expanded", String(!nextHidden));
                if (!nextHidden) {
                    focusAndPlaceCaret(elements.createGroupInput);
                }
            },
            disposers
        );
        addListener(
            elements.cancelGroupButton,
            "click",
            () => {
                elements.createGroupDrawer.hidden = true;
                elements.newGroupButton.setAttribute("aria-expanded", "false");
            },
            disposers
        );
        addListener(
            elements.createGroupInput,
            "keydown",
            (event) => {
                if (event.key === "Escape") {
                    event.preventDefault();
                    elements.createGroupDrawer.hidden = true;
                    elements.newGroupButton.setAttribute("aria-expanded", "false");
                }
            },
            disposers
        );
        addListener(
            elements.createGroupForm,
            "submit",
            (event) => {
                event.preventDefault();
                createGroupFromInput(elements.createGroupInput.value, paneId);
            },
            disposers
        );
        addListener(
            elements.filterInput,
            "input",
            () => {
                pane.bookmarksFilter = elements.filterInput.value ?? "";
                renderBookmarksDrawers(paneId);
            },
            disposers
        );
    };

    const bindTagsPaneListeners = (pane, disposers) => {
        const elements = pane?.drawers?.tags ?? null;
        if (!elements) {
            return;
        }
        const paneId = pane.paneId;
        addListener(elements.sortButton, "click", () => toggleTagSort(), disposers);
        addListener(
            elements.filterInput,
            "input",
            () => {
                pane.tagsFilter = elements.filterInput.value ?? "";
                renderTagsDrawers(paneId);
            },
            disposers
        );
    };

    return {
        bindBookmarksPaneListeners,
        bindTagsPaneListeners,
        createGroupFromInput,
        dispose: closeBookmarkDialog,
        handleFileMoved,
        handleFolderRenamed,
        isTargetBookmarked,
        loadBookmarksFromConfig,
        loadVaultFileTags,
        openBookmarkDialog,
        openBookmarkDialogForActiveView,
        openBookmarkTarget,
        openBookmarksDrawer,
        openTagInSearch,
        openTagsDrawer,
        promptCreateSubgroup,
        promptDeleteGroup,
        promptRenameGroup,
        recordVaultFileTagsOverride,
        removeBookmark,
        renderBookmarksDrawers,
        renderTagsDrawers,
        resetForVaultClose,
        revealFolderInFiles,
        syncHeaderBookmarkButton,
        toggleCollapseAllGroups,
        toggleCollapseAllTags,
        toggleGroupCollapsed,
        toggleTagCollapsed,
        toggleTagSort,
    };
}

function folderExistsInCatalog(state, normalizedFolder) {
    if (state.vaultFolders.some((folder) => normalizeVaultRelativePath(folder) === normalizedFolder)) {
        return true;
    }
    const prefix = `${normalizedFolder}/`;
    return (
        state.allEntities.some((entity) =>
            normalizeVaultRelativePath(entity.relativePath).startsWith(prefix)
        ) ||
        state.vaultFiles.some((file) =>
            normalizeVaultRelativePath(file.relativePath).startsWith(prefix)
        )
    );
}

function pruneCollapsedBookmarkGroups(collapsedSet, removedGroupPath) {
    const prefix = `${removedGroupPath}/`;
    for (const key of [...collapsedSet]) {
        if (key === removedGroupPath || key.startsWith(prefix)) {
            collapsedSet.delete(key);
        }
    }
}

function remapCollapsedBookmarkGroups(collapsedSet, oldGroupPath, nextGroupPath) {
    const prefix = `${oldGroupPath}/`;
    /** @type {Array<string>} */
    const nextKeys = [];
    for (const key of collapsedSet) {
        if (key === oldGroupPath) {
            nextKeys.push(nextGroupPath);
        } else if (key.startsWith(prefix)) {
            nextKeys.push(`${nextGroupPath}${key.slice(oldGroupPath.length)}`);
        } else {
            nextKeys.push(key);
        }
    }
    collapsedSet.clear();
    for (const key of nextKeys) {
        collapsedSet.add(key);
    }
}

function resolveActivePaneTarget(pane) {
    if (!pane) {
        return null;
    }
    if (pane.activeDetail !== null) {
        return {
            defaultTitle: pane.activeDetail.title || pane.activeDetail.relativePath,
            kind: /** @type {BookmarkTargetKind} */ ("entity"),
            target: pane.activeDetail.file.entity.id,
        };
    }
    if (pane.activeInvalidNom !== null) {
        return {
            defaultTitle: pane.activeInvalidNom.relativePath,
            kind: /** @type {BookmarkTargetKind} */ ("file"),
            target: pane.activeInvalidNom.relativePath,
        };
    }
    if (pane.activeVaultFile !== null) {
        return {
            defaultTitle: pane.activeVaultFile.fileName || pane.activeVaultFile.relativePath,
            kind: /** @type {BookmarkTargetKind} */ ("file"),
            target: pane.activeVaultFile.relativePath,
        };
    }
    return null;
}

function resolveTargetDisplayTitle(state, targetSpec) {
    if (typeof targetSpec.defaultTitle === "string" && targetSpec.defaultTitle.trim().length > 0) {
        return targetSpec.defaultTitle.trim();
    }
    if (targetSpec.kind === "entity") {
        const entity = state.entityLookup.get(targetSpec.target) ?? null;
        return entity?.titlePlain || entity?.relativePath || targetSpec.target;
    }
    return targetSpec.target;
}

function resolveTargetPanes(runtime, paneId = null) {
    if (paneId === null || paneId === undefined) {
        return runtime.getVisiblePanes();
    }
    const single = runtime.getPane(paneId);
    return single !== null ? [single] : [];
}

function uncollapseBookmarkGroupAncestors(collapsedSet, groupPath) {
    const segments = groupPath.split("/");
    let current = "";
    for (const segment of segments) {
        current = current.length > 0 ? `${current}/${segment}` : segment;
        collapsedSet.delete(current);
    }
}
