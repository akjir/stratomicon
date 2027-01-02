// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders for `app-base` per-window drawer views, quick switcher dialog, and shared buttons.
 */

import { formatDirectiveLabel } from "./nom_ast_helpers.js";

const MAX_PANEL_SCROLL_ANCESTOR_DEPTH = 64;

/**
 * Builds the Left drawer `Files` explorer DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix (`""` for primary window).
 * @returns {Record<string, HTMLElement>}
 */
export function buildFilesPaneDom(documentObject, container, createIcon, idPrefix = "") {
    const elementId = (baseId) => `${idPrefix}${baseId}`;
    container.dataset.appBaseDrawer = "files";

    const toolbarBundle = buildExplorerToolbar(documentObject, createIcon, elementId);
    const syncConflictsBanner = documentObject.createElement("button");
    syncConflictsBanner.type = "button";
    syncConflictsBanner.id = elementId("sidebar-sync-conflicts-banner");
    syncConflictsBanner.className = "sidebar-conflict-indicator";
    syncConflictsBanner.hidden = true;
    syncConflictsBanner.setAttribute("aria-label", "Review unresolved conflicts");
    const folderBundle = buildCreateFolderDrawer(documentObject, elementId);
    const docBundle = buildCreateDocDrawer(documentObject, elementId);

    const selectionBar = documentObject.createElement("div");
    selectionBar.className = "file-tree-selection-bar";
    selectionBar.id = elementId("file-tree-selection-bar");
    selectionBar.setAttribute("role", "region");
    selectionBar.setAttribute("aria-label", "Selected vault items");
    selectionBar.hidden = true;

    const selectionCountLabel = documentObject.createElement("span");
    selectionCountLabel.className = "file-tree-selection-count";
    selectionCountLabel.id = elementId("file-tree-selection-count");
    selectionCountLabel.setAttribute("aria-live", "polite");
    selectionCountLabel.textContent = "0 selected";

    const selectionActions = documentObject.createElement("div");
    selectionActions.className = "file-tree-selection-actions";
    const selectionMoveButton = buildTextButton(
        documentObject,
        "Move...",
        "btn btn-xs",
        "button",
        elementId("file-tree-selection-move")
    );
    const selectionClearButton = buildTextButton(
        documentObject,
        "Clear",
        "btn btn-xs",
        "button",
        elementId("file-tree-selection-clear")
    );
    selectionClearButton.setAttribute("aria-label", "Clear selection");
    selectionActions.append(selectionMoveButton, selectionClearButton);
    selectionBar.append(selectionCountLabel, selectionActions);

    const treeScroll = documentObject.createElement("div");
    treeScroll.className = "file-tree-scroll";
    const documentList = documentObject.createElement("div");
    documentList.className = "file-tree";
    documentList.id = elementId("document-list");
    documentList.setAttribute("role", "tree");
    documentList.setAttribute("aria-label", "Vault files");
    documentList.setAttribute("aria-multiselectable", "true");
    treeScroll.appendChild(documentList);

    container.replaceChildren(
        toolbarBundle.toolbar,
        syncConflictsBanner,
        folderBundle.createFolderDrawer,
        docBundle.createDocDrawer,
        selectionBar,
        treeScroll
    );

    return {
        cancelCreateButton: docBundle.cancelCreateButton,
        cancelFolderButton: folderBundle.cancelFolderButton,
        createDocDrawer: docBundle.createDocDrawer,
        createDocForm: docBundle.createDocForm,
        createFolderDrawer: folderBundle.createFolderDrawer,
        createFolderForm: folderBundle.createFolderForm,
        createFolderInput: folderBundle.createFolderInput,
        createPathInput: docBundle.createPathInput,
        createTemplateSelect: docBundle.createTemplateSelect,
        createTitleInput: docBundle.createTitleInput,
        documentList,
        explorerNewEmptyFileButton: toolbarBundle.explorerNewEmptyFileButton,
        explorerNewFolderButton: toolbarBundle.explorerNewFolderButton,
        explorerNewTemplateButton: toolbarBundle.explorerNewTemplateButton,
        selectionBar,
        selectionClearButton,
        selectionCountLabel,
        selectionMoveButton,
        syncConflictsBanner,
        toggleCreateDrawerButton: toolbarBundle.toggleCreateDrawerButton,
        treeScroll,
    };
}

/**
 * Builds one icon button element using safe DOM APIs.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {{ className: string, icon: string, id?: string, label: string, title?: string }} spec Button attributes.
 * @returns {HTMLButtonElement}
 */
export function buildIconButton(documentObject, createIcon, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = spec.className;
    if (spec.id) {
        button.id = spec.id;
    }
    button.setAttribute("aria-label", spec.label);
    button.title = spec.title ?? spec.label;
    button.appendChild(createIcon(spec.icon));
    return button;
}

/**
 * Builds the Quick Switcher dialog body (mounted via `shell.showDialog`).
 * @param {Document} documentObject DOM document factory.
 * @returns {{ quickSwitcherBody: HTMLDivElement, quickSwitcherClose: HTMLButtonElement, quickSwitcherInput: HTMLInputElement, quickSwitcherList: HTMLDivElement }}
 */
export function buildQuickSwitcherDom(documentObject) {
    const quickSwitcherBody = documentObject.createElement("div");
    quickSwitcherBody.className = "quick-switcher-modal";
    quickSwitcherBody.id = "quick-switcher-overlay";

    const inputRow = documentObject.createElement("div");
    inputRow.className = "quick-switcher-input-row";
    const quickSwitcherInput = documentObject.createElement("input");
    quickSwitcherInput.id = "quick-switcher-input";
    quickSwitcherInput.className = "quick-switcher-input";
    quickSwitcherInput.dataset.nomPlainInput = "true";
    quickSwitcherInput.type = "search";
    quickSwitcherInput.setAttribute("placeholder", "Find or open a vault file...");
    quickSwitcherInput.setAttribute("aria-label", "Find a vault file");
    const quickSwitcherClose = buildTextButton(
        documentObject,
        "Esc",
        "btn btn-xs",
        "button",
        "quick-switcher-close"
    );
    inputRow.appendChild(quickSwitcherInput);
    inputRow.appendChild(quickSwitcherClose);
    quickSwitcherBody.appendChild(inputRow);

    const quickSwitcherList = documentObject.createElement("div");
    quickSwitcherList.className = "quick-switcher-list";
    quickSwitcherList.id = "quick-switcher-list";
    quickSwitcherList.setAttribute("role", "listbox");
    quickSwitcherList.setAttribute("aria-label", "Matching vault files");
    quickSwitcherBody.appendChild(quickSwitcherList);

    const footer = documentObject.createElement("div");
    footer.className = "quick-switcher-footer";
    const hint = documentObject.createElement("span");
    hint.className = "muted-note";
    hint.textContent = "Enter to open · Ctrl+Enter to open in new window · Esc to close";
    footer.appendChild(hint);
    quickSwitcherBody.appendChild(footer);

    return {
        quickSwitcherBody,
        quickSwitcherClose,
        quickSwitcherInput,
        quickSwitcherList,
    };
}

/**
 * Builds one Right drawer inspector view pane (header + optional toggle + count + filter input + list).
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {{ countId: string, filterPlaceholder: string, heading: string, listClassName: string, listId: string, toggleButton?: { ariaLabel: string, className?: string, id: string, label: string, title?: string } | null }} spec View configuration.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {{ countNode: HTMLElement, filterInput: HTMLInputElement, listNode: HTMLElement, scrollWrap: HTMLDivElement, toggleButton: HTMLButtonElement | null }}
 */
export function buildRightListPaneDom(documentObject, container, spec, idPrefix = "") {
    container.classList.add("right-view-pane");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "right-view-header";

    const heading = documentObject.createElement("h2");
    heading.className = "section-heading";
    heading.textContent = spec.heading;
    headerRow.appendChild(heading);

    const headerActions = documentObject.createElement("div");
    headerActions.className = "right-view-header-actions";

    /** @type {HTMLButtonElement | null} */
    let toggleButton = null;
    if (spec.toggleButton) {
        toggleButton = buildTextButton(
            documentObject,
            spec.toggleButton.label,
            spec.toggleButton.className ?? "btn btn-xs",
            "button",
            `${idPrefix}${spec.toggleButton.id}`
        );
        toggleButton.setAttribute("aria-label", spec.toggleButton.ariaLabel);
        toggleButton.setAttribute("aria-pressed", "false");
        toggleButton.title = spec.toggleButton.title ?? spec.toggleButton.ariaLabel;
        headerActions.appendChild(toggleButton);
    }

    const countNode = documentObject.createElement("span");
    countNode.className = "count-pill";
    countNode.id = `${idPrefix}${spec.countId}`;
    countNode.textContent = "0";
    headerActions.appendChild(countNode);
    headerRow.appendChild(headerActions);

    const filterInput = documentObject.createElement("input");
    filterInput.className = "text-input right-view-filter";
    filterInput.dataset.nomPlainInput = "true";
    filterInput.type = "search";
    filterInput.setAttribute("placeholder", spec.filterPlaceholder);
    filterInput.setAttribute("aria-label", spec.filterPlaceholder);

    const scrollWrap = documentObject.createElement("div");
    scrollWrap.className = "right-view-scroll";
    const listNode = documentObject.createElement("div");
    listNode.className = spec.listClassName;
    listNode.id = `${idPrefix}${spec.listId}`;
    scrollWrap.appendChild(listNode);

    container.replaceChildren(headerRow, filterInput, scrollWrap);
    return { countNode, filterInput, listNode, scrollWrap, toggleButton };
}

/**
 * Builds the Left drawer `Search` pane DOM inside `container`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} container Mount container.
 * @param {string} [idPrefix] Optional window-scoped element ID prefix.
 * @returns {{ filterRow: HTMLDivElement, searchInput: HTMLInputElement, searchResultsList: HTMLElement, tagFilterInput: HTMLInputElement }}
 */
export function buildSearchPaneDom(documentObject, container, idPrefix = "") {
    container.classList.add("sidebar-search-pane");
    container.dataset.appBaseDrawer = "search";

    const searchInput = documentObject.createElement("input");
    searchInput.id = `${idPrefix}search-input`;
    searchInput.className = "text-input";
    searchInput.dataset.nomPlainInput = "true";
    searchInput.type = "search";
    searchInput.setAttribute("placeholder", "Search titles, blocks, fields, tags");
    searchInput.setAttribute("aria-label", "Search entities");

    const tagFilterInput = documentObject.createElement("input");
    tagFilterInput.id = `${idPrefix}search-tag-input`;
    tagFilterInput.className = "text-input search-tag-filter-input";
    tagFilterInput.dataset.nomPlainInput = "true";
    tagFilterInput.type = "search";
    tagFilterInput.setAttribute("placeholder", "Filter by tag (e.g. work/rust)");
    tagFilterInput.setAttribute("aria-label", "Filter search results by tag");

    const filterRow = documentObject.createElement("div");
    filterRow.className = "segmented-row segmented-compact";
    filterRow.setAttribute("role", "group");
    filterRow.setAttribute("aria-label", "Filter by entity type");

    const searchResultsList = documentObject.createElement("div");
    searchResultsList.className = "search-results-list";
    searchResultsList.id = `${idPrefix}search-results-list`;

    container.replaceChildren(searchInput, tagFilterInput, filterRow, searchResultsList);
    return { filterRow, searchInput, searchResultsList, tagFilterInput };
}

/**
 * Builds one plain text button element.
 * @param {Document} documentObject DOM document factory.
 * @param {string} label Button label text.
 * @param {string} className CSS classes.
 * @param {"button" | "reset" | "submit"} [type] HTML button type.
 * @param {string} [id] Optional element ID.
 * @returns {HTMLButtonElement}
 */
export function buildTextButton(documentObject, label, className, type = "button", id = "") {
    const button = documentObject.createElement("button");
    button.type = type;
    button.className = className;
    if (id) {
        button.id = id;
    }
    button.textContent = label;
    return button;
}

/**
 * Rebuilds the Search pane directive filter pills dynamically from `ActiveSchema.entityRules`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement | null | undefined} filterRow Target segmented filter row.
 * @param {ActiveSchema | null | undefined} activeSchema Active compiled ruleset schema.
 * @param {string} activeDirective Currently selected directive filter (`"all"` or `<directive>`).
 * @param {(directive: string) => void} onSelectDirective Filter click callback.
 */
export function syncSearchDirectiveFilters(
    documentObject,
    filterRow,
    activeSchema,
    activeDirective,
    onSelectDirective
) {
    if (!filterRow) {
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    /** @type {Array<[string, string]>} */
    const entries = [["all", "All"]];
    const sortedRules = [...(activeSchema?.entityRules ?? [])].sort((left, right) => {
        const leftWeight = left.directive === "document" ? 0 : left.directive === "template" ? 1 : 2;
        const rightWeight =
            right.directive === "document" ? 0 : right.directive === "template" ? 1 : 2;
        if (leftWeight !== rightWeight) {
            return leftWeight - rightWeight;
        }
        return left.directive.localeCompare(right.directive);
    });
    for (const rule of sortedRules) {
        entries.push([rule.directive, formatDirectiveLabel(rule.directive)]);
    }

    for (const [directive, label] of entries) {
        const button = buildTextButton(documentObject, label, "btn btn-xs", "button");
        button.setAttribute("data-filter-directive", directive);
        button.setAttribute("aria-pressed", String(directive === activeDirective));
        button.addEventListener("click", () => {
            onSelectDirective(directive);
        });
        fragment.appendChild(button);
    }
    filterRow.replaceChildren(fragment);
}

/**
 * Preserves scroll offsets across `target` and scrolled ancestor panel containers during DOM
 * replacement, delegating to `options.uiDom.preserveScrollPosition` when provided or locking
 * descendant `minHeight` and restoring scroll offsets in `finally`.
 * @template T
 * @param {ParentNode | Element | null | undefined} target Mutated list or panel container.
 * @param {() => T} mutate Synchronous DOM replacement callback.
 * @param {{ lockMinHeight?: boolean, scrollContainer?: Element | null, uiDom?: { preserveScrollPosition?: Function } | null } | null} [options] Optional scroll container and UI kit delegate.
 * @returns {T | undefined}
 */
export function preservePanelScrollPosition(target, mutate, options = null) {
    if (typeof mutate !== "function") {
        return undefined;
    }
    if (typeof options?.uiDom?.preserveScrollPosition === "function") {
        return options.uiDom.preserveScrollPosition(target, mutate, options);
    }
    if (!target || typeof target !== "object") {
        return mutate();
    }
    const scrolledContainers = collectScrolledPanelContainers(
        target,
        options?.scrollContainer ?? null
    );
    if (scrolledContainers.length === 0) {
        return mutate();
    }

    const lockMinHeight = options?.lockMinHeight !== false;
    const targetElement = /** @type {HTMLElement} */ (target);
    const hasScrolledAncestor = scrolledContainers.some(
        (entry) => entry.element !== targetElement && entry.scrollTop > 0
    );
    let lockedMinHeight = false;
    let previousMinHeight = "";
    if (lockMinHeight && hasScrolledAncestor && targetElement.style) {
        const currentHeight = measurePanelElementHeightPx(targetElement);
        if (currentHeight > 0) {
            previousMinHeight = targetElement.style.minHeight ?? "";
            targetElement.style.minHeight = `${Math.ceil(currentHeight)}px`;
            lockedMinHeight = true;
        }
    }

    try {
        return mutate();
    } finally {
        if (lockedMinHeight && targetElement.style) {
            targetElement.style.minHeight = previousMinHeight;
        }
        restoreScrolledPanelContainers(scrolledContainers);
    }
}

/**
 * Builds the collapsible New entity / template drawer for the explorer sidebar.
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Scoped element ID builder.
 * @returns {{ cancelCreateButton: HTMLButtonElement, createDocDrawer: HTMLElement, createDocForm: HTMLFormElement, createPathInput: HTMLInputElement, createTemplateSelect: HTMLSelectElement, createTitleInput: HTMLInputElement }}
 */
function buildCreateDocDrawer(documentObject, elementId) {
    const createDocDrawer = documentObject.createElement("section");
    createDocDrawer.className = "create-drawer";
    createDocDrawer.id = elementId("create-doc-drawer");
    createDocDrawer.hidden = true;

    const createDocForm = documentObject.createElement("form");
    createDocForm.className = "field-stack";
    createDocForm.id = elementId("create-doc-form");

    const createTitleInput = documentObject.createElement("input");
    createTitleInput.id = elementId("create-title-input");
    createTitleInput.className = "text-input";
    createTitleInput.dataset.nomPlainInput = "true";
    createTitleInput.type = "text";
    createTitleInput.setAttribute("placeholder", "File name");
    createTitleInput.setAttribute("aria-label", "New file name");
    createDocForm.appendChild(createTitleInput);

    const createTemplateSelect = documentObject.createElement("select");
    createTemplateSelect.id = elementId("create-template-select");
    createTemplateSelect.className = "select-input";
    createTemplateSelect.setAttribute("aria-label", "Entity type or template");
    createDocForm.appendChild(createTemplateSelect);

    const createPathInput = documentObject.createElement("input");
    createPathInput.id = elementId("create-path-input");
    createPathInput.className = "text-input";
    createPathInput.dataset.nomPlainInput = "true";
    createPathInput.type = "text";
    createPathInput.setAttribute("placeholder", "Optional path, e.g. tasks/demo.nom");
    createPathInput.setAttribute("aria-label", "Optional relative .nom path");
    createDocForm.appendChild(createPathInput);

    const createDocActions = documentObject.createElement("div");
    createDocActions.className = "inline-group";
    const submitDocButton = buildTextButton(documentObject, "Create", "btn btn-primary btn-xs", "submit");
    const cancelCreateButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-xs",
        "button",
        elementId("cancel-create-button")
    );
    createDocActions.appendChild(submitDocButton);
    createDocActions.appendChild(cancelCreateButton);
    createDocForm.appendChild(createDocActions);
    createDocDrawer.appendChild(createDocForm);

    return {
        cancelCreateButton,
        createDocDrawer,
        createDocForm,
        createPathInput,
        createTemplateSelect,
        createTitleInput,
    };
}

/**
 * Builds the collapsible New folder drawer for the explorer sidebar.
 * @param {Document} documentObject DOM document factory.
 * @param {(baseId: string) => string} elementId Scoped element ID builder.
 * @returns {{ cancelFolderButton: HTMLButtonElement, createFolderDrawer: HTMLElement, createFolderForm: HTMLFormElement, createFolderInput: HTMLInputElement }}
 */
function buildCreateFolderDrawer(documentObject, elementId) {
    const createFolderDrawer = documentObject.createElement("section");
    createFolderDrawer.className = "create-drawer";
    createFolderDrawer.id = elementId("create-folder-drawer");
    createFolderDrawer.hidden = true;

    const createFolderForm = documentObject.createElement("form");
    createFolderForm.className = "field-stack";
    createFolderForm.id = elementId("create-folder-form");

    const createFolderInput = documentObject.createElement("input");
    createFolderInput.id = elementId("create-folder-input");
    createFolderInput.className = "text-input mono-input";
    createFolderInput.dataset.nomPlainInput = "true";
    createFolderInput.type = "text";
    createFolderInput.setAttribute("placeholder", "Folder path, e.g. projects/q4");
    createFolderInput.setAttribute("aria-label", "New folder path");
    createFolderForm.appendChild(createFolderInput);

    const folderActions = documentObject.createElement("div");
    folderActions.className = "inline-group";
    const submitFolderButton = buildTextButton(
        documentObject,
        "Create folder",
        "btn btn-primary btn-xs",
        "submit"
    );
    const cancelFolderButton = buildTextButton(
        documentObject,
        "Cancel",
        "btn btn-xs",
        "button",
        elementId("cancel-folder-button")
    );
    folderActions.appendChild(submitFolderButton);
    folderActions.appendChild(cancelFolderButton);
    createFolderForm.appendChild(folderActions);
    createFolderDrawer.appendChild(createFolderForm);

    return {
        cancelFolderButton,
        createFolderDrawer,
        createFolderForm,
        createFolderInput,
    };
}

/**
 * Builds the top explorer action icon bar.
 * @param {Document} documentObject DOM document factory.
 * @param {(iconName: string, extraClass?: string) => SVGElement} createIcon Safe icon factory.
 * @param {(baseId: string) => string} elementId Scoped element ID builder.
 * @returns {{ explorerNewEmptyFileButton: HTMLButtonElement, explorerNewFolderButton: HTMLButtonElement, explorerNewTemplateButton: HTMLButtonElement, toggleCreateDrawerButton: HTMLButtonElement, toolbar: HTMLDivElement }}
 */
function buildExplorerToolbar(documentObject, createIcon, elementId) {
    const toolbar = documentObject.createElement("div");
    toolbar.className = "explorer-toolbar";

    const explorerNewEmptyFileButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "edit",
        id: elementId("explorer-new-empty-file-button"),
        label: "New empty file",
    });
    const explorerNewFolderButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "folder-plus",
        id: elementId("explorer-new-folder-button"),
        label: "New folder",
    });
    explorerNewFolderButton.setAttribute("aria-expanded", "false");

    const toggleCreateDrawerButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "file-text",
        id: elementId("toggle-create-drawer-button"),
        label: "New entity or from template",
        title: "New entity or from template (Ctrl+N)",
    });
    toggleCreateDrawerButton.setAttribute("aria-expanded", "false");

    const explorerNewTemplateButton = buildIconButton(documentObject, createIcon, {
        className: "icon-btn icon-btn-sm",
        icon: "template",
        id: elementId("explorer-new-template-button"),
        label: "New template",
    });

    toolbar.appendChild(explorerNewEmptyFileButton);
    toolbar.appendChild(explorerNewFolderButton);
    toolbar.appendChild(toggleCreateDrawerButton);
    toolbar.appendChild(explorerNewTemplateButton);

    return {
        explorerNewEmptyFileButton,
        explorerNewFolderButton,
        explorerNewTemplateButton,
        toggleCreateDrawerButton,
        toolbar,
    };
}

/**
 * Collects unique scrolled ancestor panel elements up to `MAX_PANEL_SCROLL_ANCESTOR_DEPTH`.
 * @param {ParentNode | Element} target Mutated panel container.
 * @param {Element | null} explicitScrollContainer Optional explicit scroll container.
 * @returns {Array<{ element: HTMLElement, scrollLeft: number, scrollTop: number }>}
 */
function collectScrolledPanelContainers(target, explicitScrollContainer) {
    /** @type {Array<{ element: HTMLElement, scrollLeft: number, scrollTop: number }>} */
    const snapshots = [];
    /** @type {Set<object>} */
    const recorded = new Set();

    const recordIfScrolled = (candidate) => {
        if (!candidate || typeof candidate !== "object" || recorded.has(candidate)) {
            return;
        }
        recorded.add(candidate);
        const element = /** @type {HTMLElement} */ (candidate);
        const scrollTop =
            typeof element.scrollTop === "number" &&
            Number.isFinite(element.scrollTop) &&
            element.scrollTop > 0
                ? element.scrollTop
                : 0;
        const scrollLeft =
            typeof element.scrollLeft === "number" &&
            Number.isFinite(element.scrollLeft) &&
            element.scrollLeft > 0
                ? element.scrollLeft
                : 0;
        if (scrollTop > 0 || scrollLeft > 0) {
            snapshots.push({ element, scrollLeft, scrollTop });
        }
    };

    if (explicitScrollContainer !== null && explicitScrollContainer !== undefined) {
        recordIfScrolled(explicitScrollContainer);
    }

    /** @type {Set<object>} */
    const visited = new Set();
    let current = /** @type {any} */ (target);
    for (
        let depth = 0;
        depth < MAX_PANEL_SCROLL_ANCESTOR_DEPTH && current !== null && current !== undefined;
        depth += 1
    ) {
        if (typeof current !== "object" || visited.has(current)) {
            break;
        }
        visited.add(current);
        if (current.nodeType === 1) {
            recordIfScrolled(current);
        }
        current = current.parentElement ?? current.parentNode ?? null;
    }
    return snapshots;
}

/**
 * Reads an element's positive rendered height in pixels for temporary `minHeight` locking.
 * @param {HTMLElement} element Target element.
 * @returns {number}
 */
function measurePanelElementHeightPx(element) {
    if (typeof element.getBoundingClientRect === "function") {
        const rect = element.getBoundingClientRect();
        if (rect && typeof rect.height === "number" && Number.isFinite(rect.height) && rect.height > 0) {
            return rect.height;
        }
    }
    const offsetHeight = /** @type {{ offsetHeight?: unknown }} */ (element)?.offsetHeight;
    return typeof offsetHeight === "number" && Number.isFinite(offsetHeight) && offsetHeight > 0
        ? offsetHeight
        : 0;
}

/**
 * Restores saved positive scroll offsets across captured panel containers, batching reads before writes.
 * @param {Array<{ element: HTMLElement, scrollLeft: number, scrollTop: number }>} snapshots Captured scroll states.
 */
function restoreScrolledPanelContainers(snapshots) {
    /** @type {Array<{ element: HTMLElement, nextLeft: number | null, nextTop: number | null }>} */
    const pendingWrites = [];
    for (const entry of snapshots) {
        const nextTop =
            entry.scrollTop > 0 && entry.element.scrollTop !== entry.scrollTop
                ? entry.scrollTop
                : null;
        const nextLeft =
            entry.scrollLeft > 0 && entry.element.scrollLeft !== entry.scrollLeft
                ? entry.scrollLeft
                : null;
        if (nextTop !== null || nextLeft !== null) {
            pendingWrites.push({ element: entry.element, nextLeft, nextTop });
        }
    }
    for (const write of pendingWrites) {
        if (write.nextTop !== null) {
            write.element.scrollTop = write.nextTop;
        }
        if (write.nextLeft !== null) {
            write.element.scrollLeft = write.nextLeft;
        }
    }
}
