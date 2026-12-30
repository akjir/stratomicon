// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Delegated hierarchical `Tags` tree renderer (`tag1/subtag`) with `O(k)` multi-occurrence
 * active-row updates, in-place single-tag collapse/expand, windowed per-tag leaf pagination,
 * scroll preservation on full rebuilds, and WAI-ARIA arrow-key navigation.
 */

/** Default maximum direct entity leaf buttons rendered per expanded tag before showing a "Show more" control. */
export const DEFAULT_TAG_ENTITY_PAGE_SIZE = 100;

/**
 * @typedef {import("./tags_model.js").TagTreeNode} TagTreeNode
 * @typedef {import("./tags_model.js").TagTreeRoot} TagTreeRoot
 */

/**
 * @typedef {{
 *   chevron: HTMLElement,
 *   childrenContainer: HTMLElement | null,
 *   node: TagTreeNode,
 *   toggleButton: HTMLButtonElement,
 *   wrapper: HTMLElement,
 * }} TagGroupDomRecord
 */

/**
 * @typedef {{
 *   activeEntityId?: string | null,
 *   activeVaultFilePath?: string | null,
 *   collapsedTags: Set<string>,
 *   createIcon?: (name: string, extraClass?: string) => SVGElement,
 *   filterQuery?: string,
 *   maxVisibleEntitiesPerTag?: number,
 *   scrollContainer?: HTMLElement | null,
 * }} TagsTreeViewState
 */

/**
 * @typedef {{
 *   onFilterTagInSearch: (tagPath: string) => void,
 *   onSelectEntity: (entityId: string, openInNewWindow: boolean) => void,
 *   onSelectVaultFile?: (relativePath: string, openInNewWindow: boolean) => void,
 *   onToggleTag: (tagKey: string) => void,
 * }} TagsTreeCallbacks
 */

/**
 * @typedef {{
 *   activeElements: Array<HTMLButtonElement>,
 *   activeEntityId: string | null,
 *   activeVaultFilePath: string | null,
 *   callbacks: TagsTreeCallbacks,
 *   collapsedKey: string,
 *   collapsedTagsSnapshot: Set<string>,
 *   delegatedBound: boolean,
 *   entityRowsById: Map<string, Array<HTMLButtonElement>>,
 *   fileRowsByPath: Map<string, Array<HTMLButtonElement>>,
 *   filterQuery: string,
 *   lastViewState: TagsTreeViewState | null,
 *   renderedLimitsVersion: number,
 *   tagGroupsByKey: Map<string, TagGroupDomRecord>,
 *   treeRef: TagTreeRoot | null,
 *   visibleEntityLimits: Map<string, number>,
 *   visibleLimitsVersion: number,
 * }} TagsTreeDomCache
 */

/** @type {WeakMap<HTMLElement, TagsTreeDomCache>} */
const TAGS_TREE_CACHE = new WeakMap();

/**
 * Renders the hierarchical `Tags` tree (`tag1/subtag`) into `container` with delegated listeners,
 * `O(k)` active-row updates, in-place single-tag toggles, per-tag leaf pagination, and scroll preservation.
 * @param {HTMLElement} container Tags tree container element.
 * @param {TagTreeRoot} tree Resolved hierarchical tag tree.
 * @param {TagsTreeViewState} viewState Visual state.
 * @param {TagsTreeCallbacks} callbacks Interaction callbacks.
 */
export function renderTagsTree(container, tree, viewState, callbacks) {
    const cache = acquireTagsTreeCache(container, callbacks);
    cache.lastViewState = viewState;
    const documentObject = container.ownerDocument;
    const trimmedFilter =
        typeof viewState.filterQuery === "string" ? viewState.filterQuery.trim() : "";
    const forceExpanded = trimmedFilter.length > 0;
    const scrollContainer = resolveScrollContainer(container, viewState.scrollContainer);
    const filterChanged = cache.treeRef !== null && cache.filterQuery !== trimmedFilter;

    if (!tree.children || tree.children.length === 0) {
        resetTagsTreeCacheStructure(cache);
        cache.filterQuery = trimmedFilter;
        const empty = documentObject.createElement("p");
        empty.className = "muted-note tree-empty-note";
        empty.textContent =
            trimmedFilter.length > 0
                ? "No tags match this filter."
                : "No tags in this vault yet. Add tags such as work/backend to any document or image.";
        container.replaceChildren(empty);
        if (filterChanged && scrollContainer !== null) {
            scrollContainer.scrollTop = 0;
        }
        return;
    }

    const collapsedKey = forceExpanded ? "" : serializeKeySet(viewState.collapsedTags);
    const sameTreeAndFilter =
        cache.treeRef === tree &&
        cache.filterQuery === trimmedFilter &&
        cache.renderedLimitsVersion === cache.visibleLimitsVersion &&
        container.childNodes.length > 0;

    if (sameTreeAndFilter && cache.collapsedKey === collapsedKey) {
        syncTagsTreeActiveRows(
            cache,
            viewState.activeEntityId ?? null,
            viewState.activeVaultFilePath ?? null
        );
        return;
    }

    if (sameTreeAndFilter && !forceExpanded) {
        const changedKeys = diffKeySets(cache.collapsedTagsSnapshot, viewState.collapsedTags);
        if (changedKeys.length === 1) {
            const changedKey = changedKeys[0];
            const groupRecord = cache.tagGroupsByKey.get(changedKey) ?? null;
            if (groupRecord !== null) {
                const searchIconTemplate = createSearchIconTemplate(viewState.createIcon);
                patchTagGroupCollapsedState(
                    documentObject,
                    groupRecord,
                    viewState.collapsedTags.has(changedKey),
                    viewState,
                    cache,
                    searchIconTemplate
                );
            }
            cache.collapsedKey = collapsedKey;
            cache.collapsedTagsSnapshot = cloneKeySet(viewState.collapsedTags);
            syncTagsTreeActiveRows(
                cache,
                viewState.activeEntityId ?? null,
                viewState.activeVaultFilePath ?? null
            );
            return;
        }
    }

    const savedScrollTop =
        !filterChanged && scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
            ? scrollContainer.scrollTop
            : null;
    if (filterChanged) {
        cache.visibleEntityLimits.clear();
    }

    cache.tagGroupsByKey.clear();
    cache.entityRowsById.clear();
    cache.fileRowsByPath.clear();
    cache.activeElements.length = 0;
    cache.activeEntityId = null;
    cache.activeVaultFilePath = null;

    const searchIconTemplate = createSearchIconTemplate(viewState.createIcon);
    const fragment = documentObject.createDocumentFragment();
    for (const node of tree.children) {
        fragment.appendChild(
            buildTagNodeElement(
                documentObject,
                node,
                viewState,
                forceExpanded,
                cache,
                searchIconTemplate
            )
        );
    }
    container.replaceChildren(fragment);

    if (cache.visibleEntityLimits.size > 0 && cache.treeRef !== tree) {
        for (const cachedKey of [...cache.visibleEntityLimits.keys()]) {
            if (!cache.tagGroupsByKey.has(cachedKey)) {
                cache.visibleEntityLimits.delete(cachedKey);
            }
        }
    }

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
    cache.collapsedTagsSnapshot = forceExpanded ? new Set() : cloneKeySet(viewState.collapsedTags);
    cache.renderedLimitsVersion = cache.visibleLimitsVersion;
    syncTagsTreeActiveRows(
        cache,
        viewState.activeEntityId ?? null,
        viewState.activeVaultFilePath ?? null
    );
}

/**
 * Returns or initializes the `WeakMap`-backed cache for `container` and binds delegated listeners once.
 * @param {HTMLElement} container Tags tree root container.
 * @param {TagsTreeCallbacks} callbacks Latest interaction callbacks.
 * @returns {TagsTreeDomCache}
 */
function acquireTagsTreeCache(container, callbacks) {
    let cache = TAGS_TREE_CACHE.get(container);
    if (!cache) {
        cache = {
            activeElements: [],
            activeEntityId: null,
            activeVaultFilePath: null,
            callbacks,
            collapsedKey: "",
            collapsedTagsSnapshot: new Set(),
            delegatedBound: false,
            entityRowsById: new Map(),
            fileRowsByPath: new Map(),
            filterQuery: "",
            lastViewState: null,
            renderedLimitsVersion: 0,
            tagGroupsByKey: new Map(),
            treeRef: null,
            visibleEntityLimits: new Map(),
            visibleLimitsVersion: 0,
        };
        TAGS_TREE_CACHE.set(container, cache);
    } else {
        cache.callbacks = callbacks;
    }
    if (!cache.delegatedBound) {
        cache.delegatedBound = true;
        bindDelegatedTagsListeners(container, cache);
    }
    return cache;
}

function appendSearchIcon(searchButton, searchIconTemplate, createIcon) {
    if (searchIconTemplate !== null && typeof searchIconTemplate.cloneNode === "function") {
        searchButton.appendChild(searchIconTemplate.cloneNode(true));
        return;
    }
    if (typeof createIcon === "function") {
        searchButton.appendChild(createIcon("search", "ui-icon-xs"));
        return;
    }
    searchButton.textContent = "?";
}

/**
 * Binds delegated `click`, `auxclick`, and `keydown` handlers once on the tags tree container.
 * @param {HTMLElement} container Tags tree root container.
 * @param {TagsTreeDomCache} cache Shared container cache holding live callbacks.
 */
function bindDelegatedTagsListeners(container, cache) {
    container.addEventListener("click", (event) => {
        const button = findClosestTreeButton(event.target, container);
        if (button === null) {
            return;
        }
        const showMoreTagKey = button.getAttribute("data-show-more-tag");
        if (showMoreTagKey !== null) {
            expandTagEntityWindow(container, cache, showMoreTagKey);
            return;
        }
        const searchTagPath = button.getAttribute("data-tag-search-path");
        if (searchTagPath !== null) {
            event.stopPropagation();
            cache.callbacks.onFilterTagInSearch?.(searchTagPath);
            return;
        }
        const tagKey = button.getAttribute("data-tag-key");
        if (tagKey !== null) {
            cache.callbacks.onToggleTag?.(tagKey);
            return;
        }
        const entityId = button.getAttribute("data-entity-id");
        if (entityId !== null) {
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            cache.callbacks.onSelectEntity?.(entityId, openInNewWindow);
            return;
        }
        const filePath = button.getAttribute("data-tag-file-path");
        if (filePath !== null) {
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            cache.callbacks.onSelectVaultFile?.(filePath, openInNewWindow);
        }
    });

    container.addEventListener("auxclick", (event) => {
        if (event.button !== 1) {
            return;
        }
        const button = findClosestTreeButton(event.target, container);
        if (button === null) {
            return;
        }
        const entityId = button.getAttribute("data-entity-id");
        if (entityId !== null) {
            event.preventDefault();
            cache.callbacks.onSelectEntity?.(entityId, true);
            return;
        }
        const filePath = button.getAttribute("data-tag-file-path");
        if (filePath !== null) {
            event.preventDefault();
            cache.callbacks.onSelectVaultFile?.(filePath, true);
        }
    });

    container.addEventListener("keydown", (event) => {
        const button = findClosestTreeButton(event.target, container);
        if (button === null || button.getAttribute("data-tag-search-path") !== null) {
            return;
        }
        handleTagTreeArrowNavigation(event, container, button, cache);
    });
}

/**
 * Builds the `.tree-folder-children` container for an expanded tag node, applying per-tag leaf pagination.
 * @param {Document} documentObject DOM document factory.
 * @param {TagTreeNode} node Tag tree node.
 * @param {TagsTreeViewState} viewState Visual state.
 * @param {boolean} forceExpanded True when active filter forces expansion.
 * @param {TagsTreeDomCache} cache Container DOM cache.
 * @param {SVGElement | null} searchIconTemplate Reusable search icon SVG template.
 * @returns {HTMLDivElement}
 */
function buildTagChildrenContainer(
    documentObject,
    node,
    viewState,
    forceExpanded,
    cache,
    searchIconTemplate
) {
    const children = documentObject.createElement("div");
    children.className = "tree-folder-children";
    children.setAttribute("role", "group");

    for (const childNode of node.children) {
        children.appendChild(
            buildTagNodeElement(
                documentObject,
                childNode,
                viewState,
                forceExpanded,
                cache,
                searchIconTemplate
            )
        );
    }

    const directEntities = node.directEntities ?? [];
    const directFiles = node.directFiles ?? [];
    const totalDirectItems = directEntities.length + directFiles.length;
    const pageSize = resolveTagEntityPageSize(viewState);
    const visibleLimit = cache.visibleEntityLimits.get(node.key) ?? pageSize;
    const renderCount = Math.min(totalDirectItems, visibleLimit);

    for (let index = 0; index < renderCount; index += 1) {
        if (index < directEntities.length) {
            const entity = directEntities[index];
            const itemButton = documentObject.createElement("button");
            itemButton.type = "button";
            itemButton.className = "tree-file-item";
            itemButton.setAttribute("role", "treeitem");
            itemButton.setAttribute("data-entity-id", entity.id);
            itemButton.setAttribute("data-relative-path", entity.relativePath);
            itemButton.title = entity.relativePath;

            const label = documentObject.createElement("span");
            label.className = "tree-file-label";
            label.textContent = entity.titlePlain || entity.id;
            itemButton.appendChild(label);
            children.appendChild(itemButton);

            registerEntityRow(cache, entity.id, itemButton);
            continue;
        }

        const file = directFiles[index - directEntities.length];
        const itemButton = documentObject.createElement("button");
        itemButton.type = "button";
        itemButton.className = "tree-file-item";
        itemButton.setAttribute("role", "treeitem");
        itemButton.setAttribute("data-tag-file-path", file.relativePath);
        itemButton.setAttribute("data-relative-path", file.relativePath);
        itemButton.title = file.relativePath;

        const label = documentObject.createElement("span");
        label.className = "tree-file-label";
        label.textContent = file.displayName || file.fileName;
        itemButton.appendChild(label);
        if (file.extension) {
            const badge = documentObject.createElement("span");
            badge.className = "tree-ext-badge";
            badge.textContent = file.extension;
            itemButton.appendChild(badge);
        }
        children.appendChild(itemButton);

        registerFileRow(cache, file.relativePath, itemButton);
    }

    if (totalDirectItems > renderCount) {
        const remaining = totalDirectItems - renderCount;
        const nextChunk = Math.min(pageSize, remaining);
        const showMoreButton = documentObject.createElement("button");
        showMoreButton.type = "button";
        showMoreButton.className = "tree-show-more-btn";
        showMoreButton.setAttribute("data-show-more-tag", node.key);
        showMoreButton.textContent = `Show ${nextChunk} more (${remaining} remaining)`;
        children.appendChild(showMoreButton);
    }

    return children;
}

/**
 * Builds one collapsible `.tag-tree-group` node and registers it inside `cache`.
 * @param {Document} documentObject DOM document factory.
 * @param {TagTreeNode} node Tag tree node.
 * @param {TagsTreeViewState} viewState Visual state.
 * @param {boolean} forceExpanded True when active filter forces expansion.
 * @param {TagsTreeDomCache} cache Container DOM cache.
 * @param {SVGElement | null} searchIconTemplate Reusable search icon SVG template.
 * @returns {HTMLDivElement}
 */
function buildTagNodeElement(
    documentObject,
    node,
    viewState,
    forceExpanded,
    cache,
    searchIconTemplate
) {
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
    searchButton.className = "icon-btn icon-btn-sm tag-search-trigger";
    searchButton.setAttribute("data-tag-search-path", node.path);
    searchButton.setAttribute("aria-label", `Filter Search by #${node.path}`);
    searchButton.title = `Filter Search by #${node.path}`;
    appendSearchIcon(searchButton, searchIconTemplate, viewState.createIcon);

    rowWrap.append(toggleButton, searchButton);
    wrapper.appendChild(rowWrap);

    /** @type {HTMLElement | null} */
    let childrenContainer = null;
    if (!isCollapsed) {
        childrenContainer = buildTagChildrenContainer(
            documentObject,
            node,
            viewState,
            forceExpanded,
            cache,
            searchIconTemplate
        );
        wrapper.appendChild(childrenContainer);
    }

    cache.tagGroupsByKey.set(node.key, {
        chevron,
        childrenContainer,
        node,
        toggleButton,
        wrapper,
    });
    return wrapper;
}

function cloneKeySet(keys) {
    return keys ? new Set(keys) : new Set();
}

function collectVisibleTagTreeButtons(container) {
    if (typeof container.querySelectorAll !== "function") {
        return [];
    }
    return /** @type {Array<HTMLButtonElement>} */ (
        Array.from(
            container.querySelectorAll(
                "button[data-tag-key], button[data-entity-id], button[data-tag-file-path], button[data-show-more-tag]"
            )
        )
    );
}

function createSearchIconTemplate(createIcon) {
    if (typeof createIcon !== "function") {
        return null;
    }
    const template = createIcon("search", "ui-icon-xs");
    return template && typeof template.cloneNode === "function" ? template : null;
}

function diffKeySets(previousSet, nextSet) {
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

/**
 * Expands the visible leaf-entity page window for `tagKey` in place (or via scroll-preserving render).
 * @param {HTMLElement} container Tags tree root container.
 * @param {TagsTreeDomCache} cache Container DOM cache.
 * @param {string} tagKey Canonical tag key.
 */
function expandTagEntityWindow(container, cache, tagKey) {
    if (!cache.treeRef || !cache.lastViewState) {
        return;
    }
    const viewState = cache.lastViewState;
    const pageSize = resolveTagEntityPageSize(viewState);
    const currentLimit = cache.visibleEntityLimits.get(tagKey) ?? pageSize;
    cache.visibleEntityLimits.set(tagKey, currentLimit + pageSize);

    const groupRecord = cache.tagGroupsByKey.get(tagKey) ?? null;
    if (groupRecord !== null && groupRecord.childrenContainer !== null) {
        const scrollContainer = resolveScrollContainer(container, viewState.scrollContainer);
        const savedScrollTop =
            scrollContainer !== null && Number.isFinite(scrollContainer.scrollTop)
                ? scrollContainer.scrollTop
                : null;
        const forceExpanded =
            typeof viewState.filterQuery === "string" && viewState.filterQuery.trim().length > 0;
        unregisterTagSubtreeCache(cache, groupRecord.node, false);
        const searchIconTemplate = createSearchIconTemplate(viewState.createIcon);
        const nextChildren = buildTagChildrenContainer(
            container.ownerDocument,
            groupRecord.node,
            viewState,
            forceExpanded,
            cache,
            searchIconTemplate
        );
        if (typeof groupRecord.childrenContainer.replaceWith === "function") {
            groupRecord.childrenContainer.replaceWith(nextChildren);
        } else {
            groupRecord.childrenContainer.remove();
            groupRecord.wrapper.appendChild(nextChildren);
        }
        groupRecord.childrenContainer = nextChildren;
        if (scrollContainer !== null && savedScrollTop !== null) {
            scrollContainer.scrollTop = savedScrollTop;
        }
        syncTagsTreeActiveRows(
            cache,
            viewState.activeEntityId ?? null,
            viewState.activeVaultFilePath ?? null
        );
        return;
    }

    cache.visibleLimitsVersion += 1;
    renderTagsTree(container, cache.treeRef, viewState, cache.callbacks);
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

function findParentTagGroup(element, boundary) {
    let current = element.parentNode ?? null;
    const isTagToggle = element.getAttribute("data-tag-key") !== null;
    let skippedOwnGroup = false;
    while (current !== null && current !== undefined && current !== boundary) {
        if (
            current.nodeType === 1 &&
            /** @type {HTMLElement} */ (current).classList?.contains("tag-tree-group")
        ) {
            if (isTagToggle && !skippedOwnGroup) {
                skippedOwnGroup = true;
            } else {
                return /** @type {HTMLElement} */ (current);
            }
        }
        current = current.parentNode ?? null;
    }
    return null;
}

function handleTagTreeArrowNavigation(event, container, targetButton, cache) {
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
    const items = collectVisibleTagTreeButtons(container);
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
    const tagKey = targetButton.getAttribute("data-tag-key");
    const forceExpanded =
        typeof cache.lastViewState?.filterQuery === "string" &&
        cache.lastViewState.filterQuery.trim().length > 0;
    if (key === "ArrowRight" && tagKey !== null) {
        event.preventDefault();
        const isCollapsed = !forceExpanded && Boolean(cache.lastViewState?.collapsedTags?.has(tagKey));
        if (isCollapsed) {
            cache.callbacks.onToggleTag?.(tagKey);
        } else {
            items[Math.min(items.length - 1, currentIndex + 1)]?.focus?.();
        }
        return;
    }
    if (key === "ArrowLeft") {
        event.preventDefault();
        if (
            tagKey !== null &&
            !forceExpanded &&
            !cache.lastViewState?.collapsedTags?.has(tagKey)
        ) {
            cache.callbacks.onToggleTag?.(tagKey);
            return;
        }
        const parentGroup = findParentTagGroup(targetButton, container);
        const parentToggle = parentGroup?.querySelector?.("button[data-tag-key]") ?? null;
        if (parentToggle && parentToggle !== targetButton) {
            /** @type {HTMLElement} */ (parentToggle).focus?.();
        }
    }
}

function isDescendantElement(node, ancestor) {
    let current = /** @type {Node | null} */ (node ?? null);
    while (current !== null && current !== undefined) {
        if (current === ancestor) {
            return true;
        }
        current = current.parentNode ?? null;
    }
    return false;
}

/**
 * Collapses or expands one mounted tag group in place without replacing sibling DOM nodes.
 * @param {Document} documentObject DOM document factory.
 * @param {TagGroupDomRecord} groupRecord Cached DOM record for the toggled tag group.
 * @param {boolean} isCollapsed Target collapsed state.
 * @param {TagsTreeViewState} viewState Visual state.
 * @param {TagsTreeDomCache} cache Container DOM cache.
 * @param {SVGElement | null} searchIconTemplate Reusable search icon template.
 */
function patchTagGroupCollapsedState(
    documentObject,
    groupRecord,
    isCollapsed,
    viewState,
    cache,
    searchIconTemplate
) {
    groupRecord.wrapper.setAttribute("aria-expanded", String(!isCollapsed));
    groupRecord.toggleButton.classList.toggle("tree-folder-collapsed", isCollapsed);
    groupRecord.chevron.textContent = isCollapsed ? "▸" : "▾";

    if (isCollapsed) {
        unregisterTagSubtreeCache(cache, groupRecord.node, false);
        if (groupRecord.childrenContainer !== null) {
            groupRecord.childrenContainer.remove();
            groupRecord.childrenContainer = null;
        }
        return;
    }

    if (groupRecord.childrenContainer === null) {
        const childrenContainer = buildTagChildrenContainer(
            documentObject,
            groupRecord.node,
            viewState,
            false,
            cache,
            searchIconTemplate
        );
        groupRecord.wrapper.appendChild(childrenContainer);
        groupRecord.childrenContainer = childrenContainer;
    }
}

function registerEntityRow(cache, entityId, itemButton) {
    let list = cache.entityRowsById.get(entityId);
    if (!list) {
        list = [];
        cache.entityRowsById.set(entityId, list);
    }
    list.push(itemButton);
}

function registerFileRow(cache, relativePath, itemButton) {
    let list = cache.fileRowsByPath.get(relativePath);
    if (!list) {
        list = [];
        cache.fileRowsByPath.set(relativePath, list);
    }
    list.push(itemButton);
}

function resetTagsTreeCacheStructure(cache) {
    cache.activeElements.length = 0;
    cache.activeEntityId = null;
    cache.activeVaultFilePath = null;
    cache.collapsedKey = "";
    cache.collapsedTagsSnapshot.clear();
    cache.entityRowsById.clear();
    cache.fileRowsByPath.clear();
    cache.renderedLimitsVersion = 0;
    cache.tagGroupsByKey.clear();
    cache.treeRef = null;
    cache.visibleEntityLimits.clear();
    cache.visibleLimitsVersion = 0;
}

function resolveScrollContainer(container, explicitScrollContainer) {
    if (explicitScrollContainer !== null && explicitScrollContainer !== undefined) {
        return explicitScrollContainer;
    }
    const parent = /** @type {HTMLElement | null} */ (container.parentElement ?? container.parentNode ?? null);
    if (parent && parent.nodeType === 1 && Number.isFinite(parent.scrollTop)) {
        return parent;
    }
    return null;
}

function resolveTagEntityPageSize(viewState) {
    const requested = viewState?.maxVisibleEntitiesPerTag;
    return Number.isSafeInteger(requested) && requested > 0
        ? requested
        : DEFAULT_TAG_ENTITY_PAGE_SIZE;
}

function serializeKeySet(keySet) {
    if (!keySet || keySet.size === 0) {
        return "";
    }
    return [...keySet].sort().join("\0");
}

/**
 * Updates `.tree-file-item-active` across every rendered occurrence of the active entity or vault
 * file in `O(k)` time.
 * @param {TagsTreeDomCache} cache Container DOM cache.
 * @param {string | null} nextActiveEntityId Active entity ID or `null`.
 * @param {string | null} nextActiveVaultFilePath Active vault file path or `null`.
 */
function syncTagsTreeActiveRows(cache, nextActiveEntityId, nextActiveVaultFilePath) {
    const nextElements = nextActiveEntityId
        ? (cache.entityRowsById.get(nextActiveEntityId) ?? [])
        : nextActiveVaultFilePath
          ? (cache.fileRowsByPath.get(nextActiveVaultFilePath) ?? [])
          : [];
    if (
        cache.activeEntityId === nextActiveEntityId &&
        cache.activeVaultFilePath === nextActiveVaultFilePath &&
        cache.activeElements.length === nextElements.length &&
        cache.activeElements.every((element, index) => element === nextElements[index])
    ) {
        return;
    }
    for (const previousElement of cache.activeElements) {
        previousElement.classList?.remove("tree-file-item-active");
    }
    cache.activeElements.length = 0;
    for (const nextElement of nextElements) {
        nextElement.classList?.add("tree-file-item-active");
        cache.activeElements.push(nextElement);
    }
    cache.activeEntityId = nextActiveEntityId;
    cache.activeVaultFilePath = nextActiveVaultFilePath;
}

/**
 * Removes cached group and entity/file row references for `rootNode`'s descendants before detaching its children DOM.
 * @param {TagsTreeDomCache} cache Container DOM cache.
 * @param {TagTreeNode} rootNode Collapsed or replaced tag node.
 * @param {boolean} includeSelf Whether to remove `rootNode` itself from `tagGroupsByKey`.
 */
function unregisterTagSubtreeCache(cache, rootNode, includeSelf) {
    const groupRecord = cache.tagGroupsByKey.get(rootNode.key) ?? null;
    const containerToPrune = includeSelf
        ? (groupRecord?.wrapper ?? null)
        : (groupRecord?.childrenContainer ?? null);

    /** @type {Array<TagTreeNode>} */
    const stack = includeSelf ? [rootNode] : [...rootNode.children];
    /** @type {Set<string>} */
    const touchedEntityIds = new Set();
    /** @type {Set<string>} */
    const touchedFilePaths = new Set();
    for (const entity of rootNode.directEntities ?? []) {
        touchedEntityIds.add(entity.id);
    }
    for (const file of rootNode.directFiles ?? []) {
        touchedFilePaths.add(file.relativePath);
    }
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current) {
            continue;
        }
        cache.tagGroupsByKey.delete(current.key);
        for (const entity of current.directEntities ?? []) {
            touchedEntityIds.add(entity.id);
        }
        for (const file of current.directFiles ?? []) {
            touchedFilePaths.add(file.relativePath);
        }
        for (const child of current.children) {
            stack.push(child);
        }
    }

    if (containerToPrune === null) {
        return;
    }
    const isInsidePruned = (element) =>
        typeof containerToPrune.contains === "function"
            ? containerToPrune.contains(element)
            : isDescendantElement(element, containerToPrune);

    for (const entityId of touchedEntityIds) {
        const rows = cache.entityRowsById.get(entityId);
        if (!rows) {
            continue;
        }
        const remaining = rows.filter((row) => !isInsidePruned(row));
        if (remaining.length === 0) {
            cache.entityRowsById.delete(entityId);
        } else {
            cache.entityRowsById.set(entityId, remaining);
        }
    }

    for (const filePath of touchedFilePaths) {
        const rows = cache.fileRowsByPath.get(filePath);
        if (!rows) {
            continue;
        }
        const remaining = rows.filter((row) => !isInsidePruned(row));
        if (remaining.length === 0) {
            cache.fileRowsByPath.delete(filePath);
        } else {
            cache.fileRowsByPath.set(filePath, remaining);
        }
    }

    if (cache.activeElements.length > 0) {
        let writeIndex = 0;
        for (let readIndex = 0; readIndex < cache.activeElements.length; readIndex += 1) {
            const element = cache.activeElements[readIndex];
            if (!isInsidePruned(element)) {
                cache.activeElements[writeIndex] = element;
                writeIndex += 1;
            }
        }
        cache.activeElements.length = writeIndex;
    }
}
