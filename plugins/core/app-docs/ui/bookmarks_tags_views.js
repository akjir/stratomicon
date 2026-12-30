// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders and delegated hierarchical tree renderers for the `app-docs` Left drawer
 * `Bookmarks` and `Tags` views.
 */

import { normalizeBookmarkGroupPath } from "./bookmarks_model.js";
import { buildIconButton, buildTextButton } from "./panel_dom.js";
import { focusAndPlaceCaret } from "./workspace_helpers.js";

export { DEFAULT_TAG_ENTITY_PAGE_SIZE, renderTagsTree } from "./tags_tree_view.js";

const CUSTOM_GROUP_SENTINEL = "__custom__";

/**
 * @typedef {import("./bookmarks_model.js").BookmarkTargetKind} BookmarkTargetKind
 * @typedef {import("./bookmarks_model.js").BookmarkTreeGroup} BookmarkTreeGroup
 * @typedef {import("./bookmarks_model.js").BookmarkTreeRoot} BookmarkTreeRoot
 * @typedef {import("./bookmarks_model.js").ResolvedBookmarkItem} ResolvedBookmarkItem
 */

/**
 * @typedef {{
 *   chevron: HTMLElement,
 *   childrenContainer: HTMLElement | null,
 *   group: BookmarkTreeGroup,
 *   toggleButton: HTMLButtonElement,
 *   wrapper: HTMLElement,
 * }} BookmarkGroupDomRecord
 */

/**
 * @typedef {{
 *   activeElement: HTMLButtonElement | null,
 *   activeKey: string | null,
 *   callbacks: { onOpenItem: (item: { kind: BookmarkTargetKind, target: string }, openInNewWindow: boolean) => void, onToggleGroup: (groupPath: string) => void },
 *   collapsedGroupsSnapshot: Set<string>,
 *   collapsedKey: string,
 *   delegatedBound: boolean,
 *   filterQuery: string,
 *   groupsByPath: Map<string, BookmarkGroupDomRecord>,
 *   itemRowsByKey: Map<string, HTMLButtonElement>,
 *   lastViewState: { activeEntityId?: string | null, activeVaultFilePath?: string | null, collapsedGroups: Set<string>, filterQuery?: string, scrollContainer?: HTMLElement | null } | null,
 *   treeRef: BookmarkTreeRoot | null,
 * }} BookmarksTreeDomCache
 */

/** @type {WeakMap<HTMLElement, BookmarksTreeDomCache>} */
const BOOKMARKS_TREE_CACHE = new WeakMap();

/**
 * Builds the Left drawer `Bookmarks` pane DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {Record<string, any>}
 */
export function buildBookmarksPaneDom(documentObject, container, createIcon, idPrefix = "") {
    const elementId = (baseId) => `${idPrefix}${baseId}`;
    container.classList.add("sidebar-bookmarks-pane");
    container.dataset.appBaseDrawer = "bookmarks";

    const toolbar = documentObject.createElement("div");
    toolbar.className = "explorer-toolbar";

    const bookmarkActiveButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "bookmark-plus",
        id: elementId("bookmarks-add-active-button"),
        label: "Bookmark active file",
    });
    const newGroupButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "folder-plus",
        id: elementId("bookmarks-new-group-button"),
        label: "New bookmark group",
    });
    newGroupButton.setAttribute("aria-expanded", "false");
    toolbar.append(bookmarkActiveButton, newGroupButton);

    const createGroupDrawer = documentObject.createElement("section");
    createGroupDrawer.className = "create-drawer";
    createGroupDrawer.id = elementId("create-bookmark-group-drawer");
    createGroupDrawer.hidden = true;

    const createGroupForm = documentObject.createElement("form");
    createGroupForm.className = "field-stack";
    createGroupForm.id = elementId("create-bookmark-group-form");

    const createGroupInput = documentObject.createElement("input");
    createGroupInput.id = elementId("create-bookmark-group-input");
    createGroupInput.className = "text-input";
    createGroupInput.dataset.nomPlainInput = "true";
    createGroupInput.type = "text";
    createGroupInput.setAttribute("placeholder", "Group path, e.g. Work/Q4");
    createGroupInput.setAttribute("aria-label", "New bookmark group path");

    const groupActions = documentObject.createElement("div");
    groupActions.className = "inline-group";
    const submitGroupButton = buildTextButton(
        documentObject,
        "Create group",
        "btn btn-primary btn-xs",
        "submit"
    );
    const cancelGroupButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-xs",
        "button",
        elementId("cancel-bookmark-group-button")
    );
    groupActions.append(submitGroupButton, cancelGroupButton);
    createGroupForm.append(createGroupInput, groupActions);
    createGroupDrawer.appendChild(createGroupForm);

    const filterInput = documentObject.createElement("input");
    filterInput.id = elementId("bookmarks-filter-input");
    filterInput.className = "text-input sidebar-drawer-filter";
    filterInput.dataset.nomPlainInput = "true";
    filterInput.type = "search";
    filterInput.setAttribute("placeholder", "Filter bookmarks...");
    filterInput.setAttribute("aria-label", "Filter bookmarks");

    const treeScroll = documentObject.createElement("div");
    treeScroll.className = "file-tree-scroll";
    const treeList = documentObject.createElement("div");
    treeList.className = "file-tree bookmarks-tree";
    treeList.id = elementId("bookmarks-list");
    treeList.setAttribute("role", "tree");
    treeList.setAttribute("aria-label", "Bookmarks");
    treeScroll.appendChild(treeList);

    container.replaceChildren(toolbar, createGroupDrawer, filterInput, treeScroll);
    return {
        bookmarkActiveButton,
        cancelGroupButton,
        createGroupDrawer,
        createGroupForm,
        createGroupInput,
        filterInput,
        newGroupButton,
        treeList,
        treeScroll,
    };
}

/**
 * Builds the Left drawer `Tags` pane DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {Record<string, any>}
 */
export function buildTagsPaneDom(documentObject, container, idPrefix = "") {
    const elementId = (baseId) => `${idPrefix}${baseId}`;
    container.classList.add("sidebar-tags-pane");
    container.dataset.appBaseDrawer = "tags";

    const toolbar = documentObject.createElement("div");
    toolbar.className = "explorer-toolbar tags-drawer-toolbar";

    const sortButton = buildTextButton(
        documentObject,
        "Name",
        "btn btn-xs tags-sort-btn",
        "button",
        elementId("tags-sort-button")
    );
    sortButton.setAttribute("aria-label", "Sort tags by name or count");
    sortButton.title = "Sort tags by name or count";

    const countPill = documentObject.createElement("span");
    countPill.className = "count-pill tags-total-count";
    countPill.id = elementId("tags-total-count");
    countPill.textContent = "0";

    toolbar.append(sortButton, countPill);

    const filterInput = documentObject.createElement("input");
    filterInput.id = elementId("tags-filter-input");
    filterInput.className = "text-input sidebar-drawer-filter";
    filterInput.dataset.nomPlainInput = "true";
    filterInput.type = "search";
    filterInput.setAttribute("placeholder", "Filter tags (e.g. work/rust)...");
    filterInput.setAttribute("aria-label", "Filter tags");

    const treeScroll = documentObject.createElement("div");
    treeScroll.className = "file-tree-scroll";
    const treeList = documentObject.createElement("div");
    treeList.className = "file-tree tags-tree";
    treeList.id = elementId("tags-list");
    treeList.setAttribute("role", "tree");
    treeList.setAttribute("aria-label", "Vault tags");
    treeScroll.appendChild(treeList);

    container.replaceChildren(toolbar, filterInput, treeScroll);
    return {
        countPill,
        filterInput,
        sortButton,
        treeList,
        treeScroll,
    };
}

/**
 * Mounts the "Add to bookmarks" / "Edit bookmark" dialog form inside `dialogBody` and returns its cleanup function.
 * @param {HTMLElement} dialogBody Dialog host container from `shell.showDialog`.
 * @param {{ displayTitle: string, existingGroup: string, existingLabel: string | null, existingGroups: Array<string>, isEdit: boolean }} model Dialog initial state.
 * @param {{ onCancel: () => void, onRemove: () => void, onSave: (result: { group: string, label: string }) => void }} callbacks Action callbacks.
 * @returns {() => void}
 */
export function mountBookmarkEditDialog(dialogBody, model, callbacks) {
    const documentObject = dialogBody.ownerDocument;
    const form = documentObject.createElement("form");
    form.className = "field-stack bookmark-dialog-form";

    const summaryNote = documentObject.createElement("p");
    summaryNote.className = "muted-note bookmark-dialog-target";
    summaryNote.textContent = model.displayTitle;
    form.appendChild(summaryNote);

    const selectLabel = documentObject.createElement("label");
    selectLabel.className = "field-stack";
    const selectTitle = documentObject.createElement("span");
    selectTitle.className = "field-label";
    selectTitle.textContent = "Group";
    const groupSelect = documentObject.createElement("select");
    groupSelect.className = "select-input";
    groupSelect.setAttribute("data-bookmark-group-select", "true");
    groupSelect.setAttribute("aria-label", "Select bookmark group");

    const rootOption = documentObject.createElement("option");
    rootOption.value = "";
    rootOption.textContent = "No group (top level)";
    groupSelect.appendChild(rootOption);

    for (const groupPath of model.existingGroups) {
        const option = documentObject.createElement("option");
        option.value = groupPath;
        option.textContent = groupPath;
        groupSelect.appendChild(option);
    }

    const customOption = documentObject.createElement("option");
    customOption.value = CUSTOM_GROUP_SENTINEL;
    customOption.textContent = "New group path...";
    groupSelect.appendChild(customOption);

    groupSelect.value =
        model.existingGroup.length === 0
            ? ""
            : model.existingGroups.includes(model.existingGroup)
              ? model.existingGroup
              : CUSTOM_GROUP_SENTINEL;
    selectLabel.append(selectTitle, groupSelect);
    form.appendChild(selectLabel);

    const groupInputLabel = documentObject.createElement("label");
    groupInputLabel.className = "field-stack";
    const groupInputTitle = documentObject.createElement("span");
    groupInputTitle.className = "field-label";
    groupInputTitle.textContent = "Group path (optional, use / for subgroups)";
    const groupInput = documentObject.createElement("input");
    groupInput.type = "text";
    groupInput.className = "text-input";
    groupInput.dataset.nomPlainInput = "true";
    groupInput.setAttribute("data-bookmark-group-input", "true");
    groupInput.setAttribute("placeholder", "e.g. Work/Q4");
    groupInput.value = model.existingGroup;
    groupInputLabel.append(groupInputTitle, groupInput);
    form.appendChild(groupInputLabel);

    const customLabelWrap = documentObject.createElement("label");
    customLabelWrap.className = "field-stack";
    const customLabelTitle = documentObject.createElement("span");
    customLabelTitle.className = "field-label";
    customLabelTitle.textContent = "Custom label (optional)";
    const labelInput = documentObject.createElement("input");
    labelInput.type = "text";
    labelInput.className = "text-input";
    labelInput.dataset.nomPlainInput = "true";
    labelInput.setAttribute("data-bookmark-label-input", "true");
    labelInput.setAttribute("placeholder", model.displayTitle);
    labelInput.value = model.existingLabel ?? "";
    customLabelWrap.append(customLabelTitle, labelInput);
    form.appendChild(customLabelWrap);

    const errorNote = documentObject.createElement("p");
    errorNote.className = "form-error-note";
    errorNote.hidden = true;
    form.appendChild(errorNote);

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "inline-group bookmark-dialog-actions";
    const saveButton = buildTextButton(
        documentObject,
        "Save bookmark",
        "btn btn-primary btn-xs",
        "submit"
    );
    actionsRow.appendChild(saveButton);

    /** @type {HTMLButtonElement | null} */
    let removeButton = null;
    if (model.isEdit) {
        removeButton = buildTextButton(
            documentObject,
            "Remove bookmark",
            "btn btn-danger btn-xs",
            "button"
        );
        removeButton.setAttribute("data-bookmark-remove-button", "true");
        actionsRow.appendChild(removeButton);
    }

    const cancelButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-xs",
        "button"
    );
    actionsRow.appendChild(cancelButton);
    form.appendChild(actionsRow);

    const handleSelectChange = () => {
        errorNote.hidden = true;
        if (groupSelect.value === CUSTOM_GROUP_SENTINEL) {
            focusAndPlaceCaret(groupInput);
            return;
        }
        groupInput.value = groupSelect.value;
    };
    const handleGroupInput = () => {
        errorNote.hidden = true;
        const trimmed = groupInput.value.trim();
        if (trimmed.length === 0) {
            groupSelect.value = "";
        } else if (model.existingGroups.includes(trimmed)) {
            groupSelect.value = trimmed;
        } else {
            groupSelect.value = CUSTOM_GROUP_SENTINEL;
        }
    };
    const handleCancel = () => {
        callbacks.onCancel();
    };
    const handleRemove = () => {
        callbacks.onRemove();
    };
    const handleSubmit = (event) => {
        event.preventDefault();
        const rawGroup = groupInput.value.trim();
        const normalizedGroup = rawGroup.length === 0 ? "" : normalizeBookmarkGroupPath(rawGroup);
        if (rawGroup.length > 0 && normalizedGroup.length === 0) {
            errorNote.textContent =
                "Enter a valid group path (up to 6 segments separated by /, no .. or control characters).";
            errorNote.hidden = false;
            return;
        }
        callbacks.onSave({ group: normalizedGroup, label: labelInput.value });
    };

    groupSelect.addEventListener("change", handleSelectChange);
    groupInput.addEventListener("input", handleGroupInput);
    cancelButton.addEventListener("click", handleCancel);
    removeButton?.addEventListener("click", handleRemove);
    form.addEventListener("submit", handleSubmit);

    dialogBody.appendChild(form);
    focusAndPlaceCaret(groupInput);

    return () => {
        groupSelect.removeEventListener("change", handleSelectChange);
        groupInput.removeEventListener("input", handleGroupInput);
        cancelButton.removeEventListener("click", handleCancel);
        removeButton?.removeEventListener("click", handleRemove);
        form.removeEventListener("submit", handleSubmit);
    };
}

/**
 * Mounts the non-empty bookmark group deletion choice dialog inside `dialogBody`.
 * @param {HTMLElement} dialogBody Dialog host container from `shell.showDialog`.
 * @param {{ containedCount: number, groupPath: string }} model Deletion context.
 * @param {{ onCancel: () => void, onDelete: (mode: "delete_items" | "keep_items") => void }} callbacks Action callbacks.
 * @returns {() => void}
 */
export function mountDeleteBookmarkGroupDialog(dialogBody, model, callbacks) {
    const documentObject = dialogBody.ownerDocument;
    const container = documentObject.createElement("div");
    container.className = "field-stack bookmark-dialog-form";

    const message = documentObject.createElement("p");
    message.className = "muted-note";
    message.textContent = `Group "${model.groupPath}" contains ${model.containedCount} bookmark(s). Choose whether to move them up or remove them.`;
    container.appendChild(message);

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "inline-group bookmark-dialog-actions";
    const keepButton = buildTextButton(
        documentObject,
        "Keep bookmarks",
        "btn btn-primary btn-xs",
        "button"
    );
    const deleteAllButton = buildTextButton(
        documentObject,
        "Delete group and bookmarks",
        "btn btn-danger btn-xs",
        "button"
    );
    const cancelButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-xs",
        "button"
    );
    actionsRow.append(keepButton, deleteAllButton, cancelButton);
    container.appendChild(actionsRow);

    const onKeep = () => callbacks.onDelete("keep_items");
    const onDeleteAll = () => callbacks.onDelete("delete_items");
    const onCancel = () => callbacks.onCancel();

    keepButton.addEventListener("click", onKeep);
    deleteAllButton.addEventListener("click", onDeleteAll);
    cancelButton.addEventListener("click", onCancel);
    dialogBody.appendChild(container);

    return () => {
        keepButton.removeEventListener("click", onKeep);
        deleteAllButton.removeEventListener("click", onDeleteAll);
        cancelButton.removeEventListener("click", onCancel);
    };
}

/**
 * Renders the hierarchical `Bookmarks` tree into `container` with delegated listeners,
 * `O(1)` active-row updates, in-place single-group collapse/expand, and scroll preservation.
 * @param {HTMLElement} container Bookmarks tree container element.
 * @param {BookmarkTreeRoot} tree Resolved bookmark tree root.
 * @param {{ activeEntityId?: string | null, activeVaultFilePath?: string | null, collapsedGroups: Set<string>, filterQuery?: string, scrollContainer?: HTMLElement | null }} viewState Visual state.
 * @param {{ onOpenItem: (item: { kind: BookmarkTargetKind, target: string }, openInNewWindow: boolean) => void, onToggleGroup: (groupPath: string) => void }} callbacks Interaction callbacks.
 */
export function renderBookmarksTree(container, tree, viewState, callbacks) {
    const cache = acquireBookmarksCache(container, callbacks);
    cache.lastViewState = viewState;
    const documentObject = container.ownerDocument;
    const trimmedFilter =
        typeof viewState.filterQuery === "string" ? viewState.filterQuery.trim() : "";
    const forceExpanded = trimmedFilter.length > 0;
    const scrollContainer = resolveBookmarksScrollContainer(container, viewState.scrollContainer);
    const filterChanged = cache.treeRef !== null && cache.filterQuery !== trimmedFilter;
    const hasEntries = (tree.groups?.length ?? 0) > 0 || (tree.items?.length ?? 0) > 0;

    if (!hasEntries) {
        resetBookmarksTreeCache(cache);
        cache.filterQuery = trimmedFilter;
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent =
            trimmedFilter.length > 0
                ? "No bookmarks match this filter."
                : "No bookmarks yet. Bookmark the active file or right-click a file or folder.";
        container.replaceChildren(empty);
        if (filterChanged && scrollContainer !== null) {
            scrollContainer.scrollTop = 0;
        }
        return;
    }

    const collapsedKey = forceExpanded ? "" : serializeBookmarksKeySet(viewState.collapsedGroups);
    const sameTreeAndFilter =
        cache.treeRef === tree &&
        cache.filterQuery === trimmedFilter &&
        container.childNodes.length > 0;

    if (sameTreeAndFilter && cache.collapsedKey === collapsedKey) {
        syncBookmarksTreeActiveRow(cache, viewState);
        return;
    }

    if (sameTreeAndFilter && !forceExpanded) {
        const changedPaths = diffBookmarksKeySets(
            cache.collapsedGroupsSnapshot,
            viewState.collapsedGroups
        );
        if (changedPaths.length === 1) {
            const changedPath = changedPaths[0];
            const groupRecord = cache.groupsByPath.get(changedPath) ?? null;
            if (groupRecord !== null) {
                patchBookmarkGroupCollapsedState(
                    documentObject,
                    groupRecord,
                    viewState.collapsedGroups.has(changedPath),
                    viewState,
                    cache
                );
            }
            cache.collapsedKey = collapsedKey;
            cache.collapsedGroupsSnapshot = new Set(viewState.collapsedGroups);
            syncBookmarksTreeActiveRow(cache, viewState);
            return;
        }
    }

    const savedScrollTop =
        !filterChanged && scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
            ? scrollContainer.scrollTop
            : null;

    cache.groupsByPath.clear();
    cache.itemRowsByKey.clear();
    cache.activeElement = null;
    cache.activeKey = null;

    const fragment = documentObject.createDocumentFragment();
    appendBookmarkChildren(documentObject, fragment, tree, viewState, forceExpanded, cache);
    container.replaceChildren(fragment);

    if (scrollContainer !== null) {
        if (filterChanged) {
            scrollContainer.scrollTop = 0;
        } else if (savedScrollTop !== null) {
            scrollContainer.scrollTop = savedScrollTop;
        }
    }

    cache.treeRef = tree;
    cache.filterQuery = trimmedFilter;
    cache.collapsedKey = collapsedKey;
    cache.collapsedGroupsSnapshot = forceExpanded ? new Set() : new Set(viewState.collapsedGroups);
    syncBookmarksTreeActiveRow(cache, viewState);
}

function acquireBookmarksCache(container, callbacks) {
    let cache = BOOKMARKS_TREE_CACHE.get(container);
    if (!cache) {
        cache = {
            activeElement: null,
            activeKey: null,
            callbacks,
            collapsedGroupsSnapshot: new Set(),
            collapsedKey: "",
            delegatedBound: false,
            filterQuery: "",
            groupsByPath: new Map(),
            itemRowsByKey: new Map(),
            lastViewState: null,
            treeRef: null,
        };
        BOOKMARKS_TREE_CACHE.set(container, cache);
    } else {
        cache.callbacks = callbacks;
    }
    if (!cache.delegatedBound) {
        cache.delegatedBound = true;
        bindBookmarksTreeListeners(container, cache);
    }
    return cache;
}

function appendBookmarkChildren(documentObject, parentContainer, node, viewState, forceExpanded, cache) {
    for (const group of node.groups ?? []) {
        parentContainer.appendChild(
            buildBookmarkGroupElement(documentObject, group, viewState, forceExpanded, cache)
        );
    }
    for (const item of node.items ?? []) {
        parentContainer.appendChild(buildBookmarkItemElement(documentObject, item, viewState, cache));
    }
}

function bindBookmarksTreeListeners(container, cache) {
    container.addEventListener("click", (event) => {
        const button = findClosestTreeButton(event.target, container);
        if (!button) {
            return;
        }
        const groupPath = button.getAttribute("data-bookmark-group-path");
        if (groupPath !== null) {
            cache.callbacks.onToggleGroup?.(groupPath);
            return;
        }
        const kind = /** @type {BookmarkTargetKind | null} */ (
            button.getAttribute("data-bookmark-kind")
        );
        const target = button.getAttribute("data-bookmark-target");
        if (kind && target) {
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            cache.callbacks.onOpenItem?.({ kind, target }, openInNewWindow);
        }
    });

    container.addEventListener("auxclick", (event) => {
        if (event.button !== 1) {
            return;
        }
        const button = findClosestTreeButton(event.target, container);
        if (!button) {
            return;
        }
        const kind = /** @type {BookmarkTargetKind | null} */ (
            button.getAttribute("data-bookmark-kind")
        );
        const target = button.getAttribute("data-bookmark-target");
        if (kind && target) {
            event.preventDefault();
            cache.callbacks.onOpenItem?.({ kind, target }, true);
        }
    });

    container.addEventListener("keydown", (event) => {
        const button = findClosestTreeButton(event.target, container);
        if (!button) {
            return;
        }
        handleBookmarksArrowNavigation(event, container, button, cache);
    });
}

function buildBookmarkGroupElement(documentObject, group, viewState, forceExpanded, cache) {
    const isCollapsed = !forceExpanded && viewState.collapsedGroups.has(group.path);
    const wrapper = documentObject.createElement("div");
    wrapper.className = "tree-folder-group";
    wrapper.setAttribute("role", "treeitem");
    wrapper.setAttribute("aria-expanded", String(!isCollapsed));
    wrapper.setAttribute("data-bookmark-group-wrapper", group.path);

    const toggleButton = documentObject.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = isCollapsed
        ? "tree-folder-row tree-folder-collapsed"
        : "tree-folder-row";
    toggleButton.setAttribute("data-bookmark-group-path", group.path);
    toggleButton.title = group.path;

    const chevron = documentObject.createElement("span");
    chevron.className = "tree-folder-chevron";
    chevron.textContent = isCollapsed ? "▸" : "▾";
    chevron.setAttribute("aria-hidden", "true");

    const nameSpan = documentObject.createElement("span");
    nameSpan.className = "tree-folder-name";
    nameSpan.textContent = group.name;

    const countSpan = documentObject.createElement("span");
    countSpan.className = "tree-count-badge";
    countSpan.textContent = String(group.totalItemCount);

    toggleButton.append(chevron, nameSpan, countSpan);
    wrapper.appendChild(toggleButton);

    /** @type {HTMLElement | null} */
    let childrenContainer = null;
    if (!isCollapsed) {
        childrenContainer = documentObject.createElement("div");
        childrenContainer.className = "tree-folder-children";
        childrenContainer.setAttribute("role", "group");
        appendBookmarkChildren(
            documentObject,
            childrenContainer,
            group,
            viewState,
            forceExpanded,
            cache
        );
        wrapper.appendChild(childrenContainer);
    }

    cache.groupsByPath.set(group.path, {
        chevron,
        childrenContainer,
        group,
        toggleButton,
        wrapper,
    });
    return wrapper;
}

function buildBookmarkItemElement(documentObject, item, _viewState, cache) {
    const itemKey = `${item.kind}:${item.target}`;

    const button = documentObject.createElement("button");
    button.type = "button";
    const classes = ["tree-file-item", "bookmark-tree-item"];
    if (item.missing) {
        classes.push("bookmark-tree-item-missing");
    }
    button.className = classes.join(" ");
    button.setAttribute("role", "treeitem");
    button.setAttribute("data-bookmark-kind", item.kind);
    button.setAttribute("data-bookmark-target", item.target);
    button.setAttribute("data-bookmark-group", item.group);
    button.title = item.missing
        ? `${item.target} (missing)`
        : item.relativePath || item.target;

    const label = documentObject.createElement("span");
    label.className = "tree-file-label";
    label.textContent = item.displayTitle;
    button.appendChild(label);

    if (item.badgeText !== null) {
        const badge = documentObject.createElement("span");
        badge.className = item.missing
            ? "tree-ext-badge tree-error-badge"
            : item.kind === "entity"
              ? "tree-kind-badge"
              : "tree-ext-badge";
        badge.textContent = item.badgeText;
        button.appendChild(badge);
    }

    cache.itemRowsByKey.set(itemKey, button);
    return button;
}

function diffBookmarksKeySets(previousSet, nextSet) {
    /** @type {Array<string>} */
    const changed = [];
    for (const key of previousSet) {
        if (!nextSet?.has(key)) {
            changed.push(key);
        }
    }
    if (nextSet) {
        for (const key of nextSet) {
            if (!previousSet.has(key)) {
                changed.push(key);
            }
        }
    }
    return changed;
}

function findClosestTreeButton(rawTarget, boundary) {
    let current = /** @type {Node | null} */ (rawTarget ?? null);
    while (current !== null && current !== undefined && current !== boundary) {
        if (current.nodeType === 1) {
            const element = /** @type {HTMLElement} */ (current);
            if (element.tagName === "BUTTON") {
                return /** @type {HTMLButtonElement} */ (element);
            }
        }
        current = current.parentNode ?? null;
    }
    return null;
}

function findParentBookmarkGroup(element, boundary) {
    let current = element.parentNode ?? null;
    const isGroupButton = element.getAttribute("data-bookmark-group-path") !== null;
    let skippedOwn = false;
    while (current !== null && current !== undefined && current !== boundary) {
        if (
            current.nodeType === 1 &&
            /** @type {HTMLElement} */ (current).getAttribute("data-bookmark-group-wrapper") !== null
        ) {
            if (isGroupButton && !skippedOwn) {
                skippedOwn = true;
            } else {
                return /** @type {HTMLElement} */ (current);
            }
        }
        current = current.parentNode ?? null;
    }
    return null;
}

function handleBookmarksArrowNavigation(event, container, targetButton, cache) {
    const key = event.key;
    if (
        key !== "ArrowDown" &&
        key !== "ArrowUp" &&
        key !== "ArrowLeft" &&
        key !== "ArrowRight" &&
        key !== "Home" &&
        key !== "End"
    ) {
        return;
    }
    if (typeof container.querySelectorAll !== "function") {
        return;
    }
    const items = /** @type {Array<HTMLButtonElement>} */ (
        Array.from(
            container.querySelectorAll(
                "button[data-bookmark-group-path], button[data-bookmark-target]"
            )
        )
    );
    const currentIndex = items.indexOf(targetButton);
    if (currentIndex === -1) {
        return;
    }
    if (key === "ArrowDown") {
        event.preventDefault();
        items[Math.min(items.length - 1, currentIndex + 1)]?.focus?.();
        return;
    }
    if (key === "ArrowUp") {
        event.preventDefault();
        items[Math.max(0, currentIndex - 1)]?.focus?.();
        return;
    }
    if (key === "Home") {
        event.preventDefault();
        items[0]?.focus?.();
        return;
    }
    if (key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus?.();
        return;
    }
    const groupPath = targetButton.getAttribute("data-bookmark-group-path");
    const forceExpanded =
        typeof cache.lastViewState?.filterQuery === "string" &&
        cache.lastViewState.filterQuery.trim().length > 0;
    if (key === "ArrowRight" && groupPath !== null) {
        event.preventDefault();
        const isCollapsed =
            !forceExpanded && Boolean(cache.lastViewState?.collapsedGroups?.has(groupPath));
        if (isCollapsed) {
            cache.callbacks.onToggleGroup?.(groupPath);
        } else {
            items[Math.min(items.length - 1, currentIndex + 1)]?.focus?.();
        }
        return;
    }
    if (key === "ArrowLeft") {
        event.preventDefault();
        if (
            groupPath !== null &&
            !forceExpanded &&
            !cache.lastViewState?.collapsedGroups?.has(groupPath)
        ) {
            cache.callbacks.onToggleGroup?.(groupPath);
            return;
        }
        const parentGroup = findParentBookmarkGroup(targetButton, container);
        const parentToggle = parentGroup?.querySelector?.("button[data-bookmark-group-path]") ?? null;
        if (parentToggle && parentToggle !== targetButton) {
            /** @type {HTMLElement} */ (parentToggle).focus?.();
        }
    }
}

function patchBookmarkGroupCollapsedState(
    documentObject,
    groupRecord,
    isCollapsed,
    viewState,
    cache
) {
    groupRecord.wrapper.setAttribute("aria-expanded", String(!isCollapsed));
    groupRecord.toggleButton.classList.toggle("tree-folder-collapsed", isCollapsed);
    groupRecord.chevron.textContent = isCollapsed ? "▸" : "▾";

    if (isCollapsed) {
        unregisterBookmarkSubtreeCache(cache, groupRecord.group);
        if (groupRecord.childrenContainer !== null) {
            groupRecord.childrenContainer.remove();
            groupRecord.childrenContainer = null;
        }
        return;
    }

    if (groupRecord.childrenContainer === null) {
        const childrenContainer = documentObject.createElement("div");
        childrenContainer.className = "tree-folder-children";
        childrenContainer.setAttribute("role", "group");
        appendBookmarkChildren(
            documentObject,
            childrenContainer,
            groupRecord.group,
            viewState,
            false,
            cache
        );
        groupRecord.wrapper.appendChild(childrenContainer);
        groupRecord.childrenContainer = childrenContainer;
    }
}

function resetBookmarksTreeCache(cache) {
    cache.activeElement = null;
    cache.activeKey = null;
    cache.collapsedGroupsSnapshot.clear();
    cache.collapsedKey = "";
    cache.groupsByPath.clear();
    cache.itemRowsByKey.clear();
    cache.treeRef = null;
}

function resolveActiveBookmarkKey(viewState) {
    if (viewState.activeEntityId) {
        return `entity:${viewState.activeEntityId}`;
    }
    if (viewState.activeVaultFilePath) {
        return `file:${viewState.activeVaultFilePath}`;
    }
    return null;
}

function resolveBookmarksScrollContainer(container, explicitScrollContainer) {
    if (explicitScrollContainer !== null && explicitScrollContainer !== undefined) {
        return explicitScrollContainer;
    }
    const parent = /** @type {HTMLElement | null} */ (
        container.parentElement ?? container.parentNode ?? null
    );
    if (parent && parent.nodeType === 1 && Number.isFinite(parent.scrollTop)) {
        return parent;
    }
    return null;
}

function serializeBookmarksKeySet(keySet) {
    if (!keySet || keySet.size === 0) {
        return "";
    }
    return [...keySet].sort().join("\0");
}

function syncBookmarksTreeActiveRow(cache, viewState) {
    const nextKey = resolveActiveBookmarkKey(viewState);
    const nextElement = nextKey !== null ? (cache.itemRowsByKey.get(nextKey) ?? null) : null;
    if (cache.activeElement === nextElement && cache.activeKey === nextKey) {
        return;
    }
    cache.activeElement?.classList?.remove("tree-file-item-active");
    nextElement?.classList?.add("tree-file-item-active");
    cache.activeElement = nextElement;
    cache.activeKey = nextKey;
}

function unregisterBookmarkSubtreeCache(cache, rootGroup) {
    /** @type {Array<BookmarkTreeGroup>} */
    const stack = [...(rootGroup.groups ?? [])];
    for (const item of rootGroup.items ?? []) {
        const key = `${item.kind}:${item.target}`;
        const row = cache.itemRowsByKey.get(key) ?? null;
        if (row !== null && row === cache.activeElement) {
            cache.activeElement = null;
            cache.activeKey = null;
        }
        cache.itemRowsByKey.delete(key);
    }
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current) {
            continue;
        }
        cache.groupsByPath.delete(current.path);
        for (const item of current.items ?? []) {
            const key = `${item.kind}:${item.target}`;
            const row = cache.itemRowsByKey.get(key) ?? null;
            if (row !== null && row === cache.activeElement) {
                cache.activeElement = null;
                cache.activeKey = null;
            }
            cache.itemRowsByKey.delete(key);
        }
        for (const childGroup of current.groups ?? []) {
            stack.push(childGroup);
        }
    }
}
