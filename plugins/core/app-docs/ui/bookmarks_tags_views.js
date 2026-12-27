// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders and delegated hierarchical tree renderers for the `app-docs` Left drawer
 * `Bookmarks` and `Tags` views.
 */

import { normalizeBookmarkGroupPath } from "./bookmarks_model.js";
import { buildIconButton, buildTextButton } from "./panel_dom.js";
import { focusAndPlaceCaret } from "./workspace_helpers.js";

const CUSTOM_GROUP_SENTINEL = "__custom__";

/**
 * @typedef {import("./bookmarks_model.js").BookmarkTargetKind} BookmarkTargetKind
 * @typedef {import("./bookmarks_model.js").BookmarkTreeGroup} BookmarkTreeGroup
 * @typedef {import("./bookmarks_model.js").BookmarkTreeRoot} BookmarkTreeRoot
 * @typedef {import("./bookmarks_model.js").ResolvedBookmarkItem} ResolvedBookmarkItem
 * @typedef {import("./tags_model.js").TagTreeNode} TagTreeNode
 * @typedef {import("./tags_model.js").TagTreeRoot} TagTreeRoot
 */

/** @type {WeakMap<HTMLElement, { callbacks: Record<string, any> }>} */
const BOOKMARKS_TREE_CACHE = new WeakMap();
/** @type {WeakMap<HTMLElement, { callbacks: Record<string, any> }>} */
const TAGS_TREE_CACHE = new WeakMap();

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
    const toggleCollapseButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "collapse-all",
        id: elementId("bookmarks-toggle-collapse-button"),
        label: "Collapse all groups",
    });
    toolbar.append(bookmarkActiveButton, newGroupButton, toggleCollapseButton);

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
        "btn btn-subtle btn-xs",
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
        toggleCollapseButton,
        treeList,
        treeScroll,
    };
}

/**
 * Builds the Left drawer `Tags` pane DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {Record<string, any>}
 */
export function buildTagsPaneDom(documentObject, container, createIcon, idPrefix = "") {
    const elementId = (baseId) => `${idPrefix}${baseId}`;
    container.classList.add("sidebar-tags-pane");
    container.dataset.appBaseDrawer = "tags";

    const toolbar = documentObject.createElement("div");
    toolbar.className = "explorer-toolbar tags-drawer-toolbar";

    const sortButton = buildTextButton(
        documentObject,
        "Name",
        "btn btn-subtle btn-xs tags-sort-btn",
        "button",
        elementId("tags-sort-button")
    );
    sortButton.setAttribute("aria-label", "Sort tags by name or count");
    sortButton.title = "Sort tags by name or count";

    const toggleCollapseButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "collapse-all",
        id: elementId("tags-toggle-collapse-button"),
        label: "Collapse all tags",
    });

    const countPill = documentObject.createElement("span");
    countPill.className = "count-pill tags-total-count";
    countPill.id = elementId("tags-total-count");
    countPill.textContent = "0";

    toolbar.append(sortButton, toggleCollapseButton, countPill);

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
        toggleCollapseButton,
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
        "btn btn-subtle btn-xs",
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
        "btn btn-subtle btn-xs",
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
 * Renders the hierarchical `Bookmarks` tree into `container` with delegated listeners.
 * @param {HTMLElement} container Bookmarks tree container element.
 * @param {BookmarkTreeRoot} tree Resolved bookmark tree root.
 * @param {{ activeEntityId?: string | null, activeVaultFilePath?: string | null, collapsedGroups: Set<string>, filterQuery?: string }} viewState Visual state.
 * @param {{ onOpenItem: (item: { kind: BookmarkTargetKind, target: string }, openInNewWindow: boolean) => void, onToggleGroup: (groupPath: string) => void }} callbacks Interaction callbacks.
 */
export function renderBookmarksTree(container, tree, viewState, callbacks) {
    ensureBookmarksListeners(container, callbacks);
    const documentObject = container.ownerDocument;
    const hasEntries = (tree.groups?.length ?? 0) > 0 || (tree.items?.length ?? 0) > 0;
    if (!hasEntries) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent =
            viewState.filterQuery && viewState.filterQuery.trim().length > 0
                ? "No bookmarks match this filter."
                : "No bookmarks yet. Bookmark the active file or right-click a file or folder.";
        container.replaceChildren(empty);
        return;
    }

    const forceExpanded = Boolean(viewState.filterQuery && viewState.filterQuery.trim().length > 0);
    const fragment = documentObject.createDocumentFragment();
    appendBookmarkChildren(documentObject, fragment, tree, viewState, forceExpanded);
    container.replaceChildren(fragment);
}

/**
 * Renders the hierarchical `Tags` tree (`tag1/subtag`) into `container` with delegated listeners.
 * @param {HTMLElement} container Tags tree container element.
 * @param {TagTreeRoot} tree Resolved hierarchical tag tree.
 * @param {{ activeEntityId?: string | null, collapsedTags: Set<string>, createIcon?: (name: string, extraClass?: string) => SVGElement, filterQuery?: string }} viewState Visual state.
 * @param {{ onFilterTagInSearch: (tagPath: string) => void, onSelectEntity: (entityId: string, openInNewWindow: boolean) => void, onToggleTag: (tagKey: string) => void }} callbacks Interaction callbacks.
 */
export function renderTagsTree(container, tree, viewState, callbacks) {
    ensureTagsListeners(container, callbacks);
    const documentObject = container.ownerDocument;
    if (!tree.children || tree.children.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent =
            viewState.filterQuery && viewState.filterQuery.trim().length > 0
                ? "No tags match this filter."
                : "No tags in this vault yet. Add tags such as work/backend to any document.";
        container.replaceChildren(empty);
        return;
    }

    const forceExpanded = Boolean(viewState.filterQuery && viewState.filterQuery.trim().length > 0);
    const fragment = documentObject.createDocumentFragment();
    for (const node of tree.children) {
        fragment.appendChild(buildTagNodeElement(documentObject, node, viewState, forceExpanded));
    }
    container.replaceChildren(fragment);
}

function appendBookmarkChildren(documentObject, parentFragment, node, viewState, forceExpanded) {
    for (const group of node.groups ?? []) {
        parentFragment.appendChild(
            buildBookmarkGroupElement(documentObject, group, viewState, forceExpanded)
        );
    }
    for (const item of node.items ?? []) {
        parentFragment.appendChild(buildBookmarkItemElement(documentObject, item, viewState));
    }
}

function buildBookmarkGroupElement(documentObject, group, viewState, forceExpanded) {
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

    if (!isCollapsed) {
        const children = documentObject.createElement("div");
        children.className = "tree-folder-children";
        children.setAttribute("role", "group");
        appendBookmarkChildren(documentObject, children, group, viewState, forceExpanded);
        wrapper.appendChild(children);
    }
    return wrapper;
}

function buildBookmarkItemElement(documentObject, item, viewState) {
    const isActive =
        (item.kind === "entity" && item.target === (viewState.activeEntityId ?? null)) ||
        (item.kind === "file" && item.target === (viewState.activeVaultFilePath ?? null));

    const button = documentObject.createElement("button");
    button.type = "button";
    const classes = ["tree-file-item", "bookmark-tree-item"];
    if (isActive) {
        classes.push("tree-file-item-active");
    }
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

    return button;
}

function buildTagNodeElement(documentObject, node, viewState, forceExpanded) {
    const isCollapsed = !forceExpanded && viewState.collapsedTags.has(node.key);
    const wrapper = documentObject.createElement("div");
    wrapper.className = "tree-folder-group tag-tree-group";
    wrapper.setAttribute("role", "treeitem");
    wrapper.setAttribute("aria-expanded", String(!isCollapsed));
    wrapper.setAttribute("data-tag-group-key", node.key);

    const rowWrap = documentObject.createElement("div");
    rowWrap.className = "tag-tree-row-wrap";

    const toggleButton = documentObject.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = isCollapsed
        ? "tree-folder-row tree-folder-collapsed tag-tree-row"
        : "tree-folder-row tag-tree-row";
    toggleButton.setAttribute("data-tag-key", node.key);
    toggleButton.setAttribute("data-tag-path", node.path);
    toggleButton.title = `#${node.path}`;

    const chevron = documentObject.createElement("span");
    chevron.className = "tree-folder-chevron";
    chevron.textContent = isCollapsed ? "▸" : "▾";
    chevron.setAttribute("aria-hidden", "true");

    const nameSpan = documentObject.createElement("span");
    nameSpan.className = "tree-folder-name";
    nameSpan.textContent = `#${node.name}`;

    const countSpan = documentObject.createElement("span");
    countSpan.className = "tree-count-badge";
    countSpan.textContent = String(node.totalEntityCount);

    toggleButton.append(chevron, nameSpan, countSpan);

    const searchButton = documentObject.createElement("button");
    searchButton.type = "button";
    searchButton.className = "icon-btn icon-btn-xs tag-search-trigger";
    searchButton.setAttribute("data-tag-search-path", node.path);
    searchButton.setAttribute("aria-label", `Filter Search by #${node.path}`);
    searchButton.title = `Filter Search by #${node.path}`;
    if (typeof viewState.createIcon === "function") {
        searchButton.appendChild(viewState.createIcon("search", "ui-icon-xs"));
    } else {
        searchButton.textContent = "?";
    }

    rowWrap.append(toggleButton, searchButton);
    wrapper.appendChild(rowWrap);

    if (!isCollapsed) {
        const children = documentObject.createElement("div");
        children.className = "tree-folder-children";
        children.setAttribute("role", "group");
        for (const childNode of node.children) {
            children.appendChild(
                buildTagNodeElement(documentObject, childNode, viewState, forceExpanded)
            );
        }
        for (const entity of node.directEntities) {
            const isActive = entity.id === (viewState.activeEntityId ?? null);
            const itemButton = documentObject.createElement("button");
            itemButton.type = "button";
            itemButton.className = isActive
                ? "tree-file-item tree-file-item-active"
                : "tree-file-item";
            itemButton.setAttribute("role", "treeitem");
            itemButton.setAttribute("data-entity-id", entity.id);
            itemButton.setAttribute("data-relative-path", entity.relativePath);
            itemButton.title = entity.relativePath;

            const label = documentObject.createElement("span");
            label.className = "tree-file-label";
            label.textContent = entity.titlePlain || entity.id;
            itemButton.appendChild(label);
            children.appendChild(itemButton);
        }
        wrapper.appendChild(children);
    }

    return wrapper;
}

function ensureBookmarksListeners(container, callbacks) {
    let record = BOOKMARKS_TREE_CACHE.get(container);
    if (record) {
        record.callbacks = callbacks;
        return;
    }
    record = { callbacks };
    BOOKMARKS_TREE_CACHE.set(container, record);

    container.addEventListener("click", (event) => {
        const button = findClosestTreeButton(event.target, container);
        if (!button) {
            return;
        }
        const groupPath = button.getAttribute("data-bookmark-group-path");
        if (groupPath !== null) {
            record.callbacks.onToggleGroup?.(groupPath);
            return;
        }
        const kind = /** @type {BookmarkTargetKind | null} */ (
            button.getAttribute("data-bookmark-kind")
        );
        const target = button.getAttribute("data-bookmark-target");
        if (kind && target) {
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            record.callbacks.onOpenItem?.({ kind, target }, openInNewWindow);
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
            record.callbacks.onOpenItem?.({ kind, target }, true);
        }
    });
}

function ensureTagsListeners(container, callbacks) {
    let record = TAGS_TREE_CACHE.get(container);
    if (record) {
        record.callbacks = callbacks;
        return;
    }
    record = { callbacks };
    TAGS_TREE_CACHE.set(container, record);

    container.addEventListener("click", (event) => {
        const button = findClosestTreeButton(event.target, container);
        if (!button) {
            return;
        }
        const searchTagPath = button.getAttribute("data-tag-search-path");
        if (searchTagPath !== null) {
            event.stopPropagation();
            record.callbacks.onFilterTagInSearch?.(searchTagPath);
            return;
        }
        const tagKey = button.getAttribute("data-tag-key");
        if (tagKey !== null) {
            record.callbacks.onToggleTag?.(tagKey);
            return;
        }
        const entityId = button.getAttribute("data-entity-id");
        if (entityId !== null) {
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            record.callbacks.onSelectEntity?.(entityId, openInNewWindow);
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
        const entityId = button.getAttribute("data-entity-id");
        if (entityId !== null) {
            event.preventDefault();
            record.callbacks.onSelectEntity?.(entityId, true);
        }
    });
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
