// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Accessible Fast Switcher and Command Palette overlay (anchored beside the Ribbon trigger when
 * opened by pointer click on desktop/tablet, centered modal when opened via keyboard shortcuts,
 * and thumb-reachable bottom sheet on mobile) for switching open windows, closing/moving windows,
 * spawning plugins, and executing shell or plugin commands (`>` prefix or Commands scope).
 */

import { collectFocusableElements, restoreFocusSafely } from "../shared/dom.js";
import { createShellIcon } from "../shared/icons.js";
import { MAX_TITLE_LENGTH, isTypeLaunchable, sanitizeLabel } from "./types.js";

const ANCHOR_DIALOG_GAP_PX = 8;
const ANCHOR_ESTIMATED_WIDTH_PX = 560;
const ANCHOR_MAX_HEIGHT_PX = 540;
const ANCHOR_MIN_HEIGHT_PX = 200;
const ANCHOR_VIEWPORT_MARGIN_PX = 16;
const COMMAND_PREFIX_PATTERN = /^\s*>+\s*/;
const MOBILE_SHEET_MAX_WIDTH_PX = 719;
const SCOPE_ORDER = Object.freeze(["workspace", "all", "launch", "commands"]);
const SWITCHER_INSTANCE_COUNTER = { nextId: 0 };

/**
 * Creates the Fast Switcher and Command Palette controller.
 * @param {{ documentObject: Document, getCommands?: () => Array<{ category?: string, description?: string, icon?: string, id: string, keywords?: Array<string>, pluginId?: string | null, shortcut?: string, title: string }>, globalObject?: StratomiconGlobalObject, onCloseWindow: (windowId: string) => void, onExecuteCommand?: (commandId: string) => void, onFocusWindow: (windowId: string) => void, onMoveWindowToNextWorkspace: (windowId: string) => void, onOpenStateChange?: (open: boolean) => void, onSpawnType: (typeId: string) => void, store: TileWorkspaceStore }} options Switcher dependencies.
 */
export function createFastSwitcher(options) {
    const {
        documentObject,
        getCommands = null,
        globalObject = /** @type {StratomiconGlobalObject} */ (globalThis),
        onCloseWindow,
        onExecuteCommand = null,
        onFocusWindow,
        onMoveWindowToNextWorkspace,
        onOpenStateChange = null,
        onSpawnType,
        store,
    } = options;

    let isOpen = false;
    let scope = "workspace";
    let selectedIndex = 0;
    let previousSelectedIndex = -1;
    let resizeBound = false;
    /** @type {number | null} */
    let resizeFrameId = null;
    /** @type {HTMLElement | null} */
    let activeAnchorElement = null;
    /** @type {Array<Record<string, any>>} */
    let renderedEntries = [];
    /** @type {Array<HTMLElement>} */
    let renderedRows = [];
    /** @type {HTMLElement | null} */
    let previousFocusElement = null;

    const backdrop = documentObject.createElement("div");
    backdrop.className = "tile-switcher-backdrop tile-fast-switcher-backdrop";
    backdrop.dataset.placement = "centered";
    backdrop.hidden = true;

    const dialog = documentObject.createElement("section");
    dialog.className = "tile-switcher-dialog";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Fast window switcher");

    const header = documentObject.createElement("div");
    header.className = "tile-switcher-header";

    SWITCHER_INSTANCE_COUNTER.nextId += 1;
    const switcherInstanceId = SWITCHER_INSTANCE_COUNTER.nextId;
    const listId = `tile-switcher-list-${switcherInstanceId}`;

    const searchIcon = createShellIcon(
        documentObject,
        "search",
        "ui-icon-xs tile-switcher-search-icon"
    );
    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "tile-switcher-input";
    searchInput.placeholder = "Switch window, launch plugin, or type > for commands...";
    searchInput.setAttribute("role", "combobox");
    searchInput.setAttribute("aria-autocomplete", "list");
    searchInput.setAttribute("aria-controls", listId);
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.setAttribute("aria-label", "Filter windows, plugins, and commands");

    const closeBtn = documentObject.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tile-win-btn";
    closeBtn.setAttribute("aria-label", "Close switcher");
    closeBtn.appendChild(createShellIcon(documentObject, "close", "ui-icon-xs"));

    header.append(searchIcon, searchInput, closeBtn);

    const scopeBar = documentObject.createElement("div");
    scopeBar.className = "tile-switcher-scopes";
    const workspaceScopeBtn = createScopeButton(documentObject, "Current workspace", true);
    const allScopeBtn = createScopeButton(documentObject, "All workspaces", false);
    const launchScopeBtn = createScopeButton(documentObject, "Launch plugin", false);
    const commandsScopeBtn = createScopeButton(documentObject, "Commands", false);
    scopeBar.append(workspaceScopeBtn, allScopeBtn, launchScopeBtn, commandsScopeBtn);

    const listHost = documentObject.createElement("div");
    listHost.id = listId;
    listHost.className = "tile-switcher-list";
    listHost.setAttribute("role", "listbox");

    const footerHint = documentObject.createElement("div");
    footerHint.className = "tile-switcher-footer";
    footerHint.textContent =
        "Enter focus or launch | Del close window | Tab switch scope | Esc dismiss";

    dialog.append(header, scopeBar, listHost, footerHint);
    backdrop.appendChild(dialog);
    documentObject.body?.appendChild(backdrop);

    const handleDocumentKeyDown = (event) => {
        if (!isOpen || event.defaultPrevented || event.key !== "Tab") {
            return;
        }
        if (dialog.contains(event.target) && dialog.contains(documentObject.activeElement)) {
            return;
        }
        event.preventDefault();
        const focusable = collectFocusableElements(dialog);
        const target = event.shiftKey
            ? focusable[focusable.length - 1] ?? searchInput
            : focusable[0] ?? searchInput;
        target?.focus?.();
    };

    const clearAnchorStyles = () => {
        backdrop.dataset.placement = "centered";
        dialog.style.left = "";
        dialog.style.top = "";
        dialog.style.maxHeight = "";
    };

    const applyAnchorPosition = (anchorElement) => {
        const rawWidth = globalObject?.innerWidth;
        const rawHeight = globalObject?.innerHeight;
        const viewportWidth =
            typeof rawWidth === "number" && Number.isFinite(rawWidth) ? rawWidth : 1280;
        const viewportHeight =
            typeof rawHeight === "number" && Number.isFinite(rawHeight) ? rawHeight : 800;
        if (
            !anchorElement ||
            typeof anchorElement.getBoundingClientRect !== "function" ||
            viewportWidth <= MOBILE_SHEET_MAX_WIDTH_PX
        ) {
            clearAnchorStyles();
            return;
        }
        backdrop.dataset.placement = "anchored";
        const anchorRect = anchorElement.getBoundingClientRect();
        const ribbonElement =
            typeof anchorElement.closest === "function"
                ? /** @type {HTMLElement | null} */ (anchorElement.closest(".tile-ribbon"))
                : null;
        const ribbonRect =
            ribbonElement && typeof ribbonElement.getBoundingClientRect === "function"
                ? ribbonElement.getBoundingClientRect()
                : null;
        const dialogRect =
            typeof dialog.getBoundingClientRect === "function"
                ? dialog.getBoundingClientRect()
                : null;
        const dialogWidth =
            dialogRect && Number.isFinite(dialogRect.width) && dialogRect.width > 0
                ? dialogRect.width
                : Math.min(
                      ANCHOR_ESTIMATED_WIDTH_PX,
                      Math.max(240, viewportWidth - ANCHOR_VIEWPORT_MARGIN_PX * 2)
                  );
        const anchorRight = Number.isFinite(anchorRect.right) ? anchorRect.right : 0;
        const rightEdge =
            ribbonRect && Number.isFinite(ribbonRect.right) && ribbonRect.right > anchorRight
                ? ribbonRect.right
                : anchorRight;
        const rawLeft = rightEdge + ANCHOR_DIALOG_GAP_PX;
        const maxLeft = Math.max(
            ANCHOR_VIEWPORT_MARGIN_PX,
            viewportWidth - dialogWidth - ANCHOR_VIEWPORT_MARGIN_PX
        );
        const clampedLeft = Math.max(ANCHOR_VIEWPORT_MARGIN_PX, Math.min(rawLeft, maxLeft));

        const rawTop = Number.isFinite(anchorRect.top) ? anchorRect.top : ANCHOR_VIEWPORT_MARGIN_PX;
        const maxTop = Math.max(
            ANCHOR_VIEWPORT_MARGIN_PX,
            viewportHeight - ANCHOR_MIN_HEIGHT_PX - ANCHOR_VIEWPORT_MARGIN_PX
        );
        const clampedTop = Math.max(ANCHOR_VIEWPORT_MARGIN_PX, Math.min(rawTop, maxTop));
        const availableHeight = Math.max(
            0,
            viewportHeight - clampedTop - ANCHOR_VIEWPORT_MARGIN_PX
        );
        const clampedMaxHeight = Math.min(ANCHOR_MAX_HEIGHT_PX, availableHeight);

        dialog.style.left = `${Math.round(clampedLeft)}px`;
        dialog.style.top = `${Math.round(clampedTop)}px`;
        dialog.style.maxHeight = `${Math.round(clampedMaxHeight)}px`;
    };

    const cancelPendingResizeFrame = () => {
        if (resizeFrameId !== null) {
            if (typeof globalObject?.cancelAnimationFrame === "function") {
                globalObject.cancelAnimationFrame(resizeFrameId);
            }
            resizeFrameId = null;
        }
    };

    const handleWindowResize = () => {
        if (!isOpen || !activeAnchorElement) {
            return;
        }
        if (typeof globalObject?.requestAnimationFrame !== "function") {
            applyAnchorPosition(activeAnchorElement);
            return;
        }
        if (resizeFrameId !== null) {
            return;
        }
        resizeFrameId = globalObject.requestAnimationFrame(() => {
            resizeFrameId = null;
            if (isOpen && activeAnchorElement) {
                applyAnchorPosition(activeAnchorElement);
            }
        });
    };

    const clearAnchorState = () => {
        cancelPendingResizeFrame();
        activeAnchorElement = null;
        if (resizeBound) {
            globalObject?.removeEventListener?.("resize", handleWindowResize);
            resizeBound = false;
        }
        clearAnchorStyles();
    };

    const syncActiveDescendant = () => {
        const activeRow =
            selectedIndex >= 0 && selectedIndex < renderedRows.length
                ? renderedRows[selectedIndex]
                : null;
        if (isOpen && activeRow && typeof activeRow.id === "string" && activeRow.id.length > 0) {
            searchInput.setAttribute("aria-activedescendant", activeRow.id);
        } else {
            searchInput.removeAttribute("aria-activedescendant");
        }
    };

    const syncScopeButtons = () => {
        const effectiveScope = searchInput.value.trim().startsWith(">") ? "commands" : scope;
        workspaceScopeBtn.setAttribute("aria-pressed", String(effectiveScope === "workspace"));
        allScopeBtn.setAttribute("aria-pressed", String(effectiveScope === "all"));
        launchScopeBtn.setAttribute("aria-pressed", String(effectiveScope === "launch"));
        commandsScopeBtn.setAttribute("aria-pressed", String(effectiveScope === "commands"));
    };

    const closeInternal = (restoreFocus) => {
        if (!isOpen) {
            return;
        }
        isOpen = false;
        backdrop.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
        searchInput.removeAttribute("aria-activedescendant");
        clearAnchorState();
        documentObject.removeEventListener("keydown", handleDocumentKeyDown, true);
        onOpenStateChange?.(false);
        const restoreTarget = previousFocusElement;
        previousFocusElement = null;
        if (restoreFocus) {
            restoreFocusSafely(restoreTarget);
        }
    };

    const close = () => closeInternal(true);

    const selectRowIndex = (nextIndex, shouldScroll) => {
        if (renderedRows.length === 0) {
            selectedIndex = 0;
            previousSelectedIndex = -1;
            syncActiveDescendant();
            return;
        }
        const clampedIndex = Math.max(0, Math.min(nextIndex, renderedRows.length - 1));
        selectedIndex = clampedIndex;
        if (previousSelectedIndex === clampedIndex) {
            syncActiveDescendant();
            return;
        }
        if (previousSelectedIndex >= 0 && previousSelectedIndex < renderedRows.length) {
            const previousRow = renderedRows[previousSelectedIndex];
            previousRow.setAttribute("aria-selected", "false");
            previousRow.dataset.selected = "false";
        }
        const nextRow = renderedRows[clampedIndex];
        if (nextRow) {
            nextRow.setAttribute("aria-selected", "true");
            nextRow.dataset.selected = "true";
            if (shouldScroll && typeof nextRow.scrollIntoView === "function") {
                nextRow.scrollIntoView({ block: "nearest" });
            }
        }
        previousSelectedIndex = clampedIndex;
        syncActiveDescendant();
    };

    const setScope = (nextScope) => {
        scope = SCOPE_ORDER.includes(nextScope) ? nextScope : "workspace";
        if (scope !== "commands") {
            const strippedQuery = searchInput.value.replace(COMMAND_PREFIX_PATTERN, "");
            if (strippedQuery !== searchInput.value) {
                searchInput.value = strippedQuery;
            }
        }
        syncScopeButtons();
        selectedIndex = 0;
        renderList();
        if (isOpen) {
            searchInput.focus?.();
        }
    };

    const getLaunchableWindowTypes = () =>
        store.getWindowTypes().filter((typeSpec) => isTypeLaunchable(typeSpec));

    const collectCommands = () => {
        if (typeof getCommands !== "function") {
            return [];
        }
        try {
            const rawCommands = getCommands();
            return Array.isArray(rawCommands) ? rawCommands : [];
        } catch {
            return [];
        }
    };

    const buildCandidates = () => {
        const rawQuery = searchInput.value.trim();
        const hasCommandPrefix = rawQuery.startsWith(">");
        if (scope === "commands" || hasCommandPrefix) {
            const commandQuery = rawQuery.replace(COMMAND_PREFIX_PATTERN, "").trim().toLowerCase();
            return collectCommands()
                .filter((command) => matchesCommandQuery(command, commandQuery))
                .map((command) => ({ command, kind: "command" }));
        }

        const query = rawQuery.toLowerCase();
        const activeWorkspaceId = store.getActiveWorkspaceId();
        const activeWorkspace = store.getActiveWorkspace();

        if (scope === "launch") {
            return getLaunchableWindowTypes()
                .filter((typeSpec) => {
                    if (!query) {
                        return true;
                    }
                    return (
                        typeSpec.title.toLowerCase().includes(query) ||
                        typeSpec.pluginId.toLowerCase().includes(query) ||
                        typeSpec.description.toLowerCase().includes(query)
                    );
                })
                .map((typeSpec) => ({ kind: "launch", typeSpec }));
        }

        /** @type {Array<TileWindowRecord>} */
        let windowRecords = [];
        if (scope === "workspace") {
            const mruIds = activeWorkspace?.mruWindowIds ?? [];
            const seen = new Set();
            for (const id of mruIds) {
                const record = store.getWindow(id);
                if (record) {
                    windowRecords.push(record);
                    seen.add(id);
                }
            }
            for (const record of store.getWorkspaceWindows(activeWorkspaceId)) {
                if (!seen.has(record.windowId)) {
                    windowRecords.push(record);
                }
            }
        } else {
            windowRecords = store.getAllWindows().sort((leftRecord, rightRecord) => {
                if (
                    leftRecord.workspaceId === activeWorkspaceId &&
                    rightRecord.workspaceId !== activeWorkspaceId
                ) {
                    return -1;
                }
                if (
                    rightRecord.workspaceId === activeWorkspaceId &&
                    leftRecord.workspaceId !== activeWorkspaceId
                ) {
                    return 1;
                }
                return leftRecord.workspaceId - rightRecord.workspaceId;
            });
        }

        /** @type {Array<{ isFocused: boolean, kind: "window", record: TileWindowRecord, subtitle: string }>} */
        const filteredWindows = [];
        for (const record of windowRecords) {
            const subtitle = resolveWindowSubtitle(record.subtitle, record.title);
            if (
                query.length > 0 &&
                !record.title.toLowerCase().includes(query) &&
                !(subtitle.length > 0 && subtitle.toLowerCase().includes(query)) &&
                !record.pluginId.toLowerCase().includes(query) &&
                !`ws ${record.workspaceId}`.includes(query)
            ) {
                continue;
            }
            filteredWindows.push({
                isFocused:
                    record.workspaceId === activeWorkspaceId &&
                    activeWorkspace?.focusedWindowId === record.windowId,
                kind: "window",
                record,
                subtitle,
            });
        }

        if (query.length > 0) {
            const matchingTypes = getLaunchableWindowTypes()
                .filter(
                    (typeSpec) =>
                        typeSpec.title.toLowerCase().includes(query) ||
                        typeSpec.pluginId.toLowerCase().includes(query)
                )
                .map((typeSpec) => ({ kind: "launch", typeSpec }));
            return [...filteredWindows, ...matchingTypes];
        }

        return filteredWindows;
    };

    const activateEntry = (entry) => {
        if (!entry) {
            return;
        }
        if (entry.kind === "command") {
            closeInternal(true);
            onExecuteCommand?.(entry.command.id);
            return;
        }
        closeInternal(false);
        if (entry.kind === "window") {
            onFocusWindow(entry.record.windowId);
        } else if (entry.kind === "launch") {
            onSpawnType(entry.typeSpec.typeId);
        }
    };

    const renderList = () => {
        syncScopeButtons();
        renderedEntries = buildCandidates();
        if (renderedEntries.length === 0) {
            renderedRows = [];
            selectedIndex = 0;
            previousSelectedIndex = -1;
            const empty = documentObject.createElement("div");
            empty.className = "tile-switcher-empty";
            const inCommandMode = scope === "commands" || searchInput.value.trim().startsWith(">");
            empty.textContent = inCommandMode
                ? "No matching commands."
                : scope === "workspace"
                  ? "No open windows in this workspace. Switch to Launch plugin or click a Ribbon icon."
                  : "No matching windows or plugins.";
            listHost.replaceChildren(empty);
            syncActiveDescendant();
            return;
        }
        selectedIndex = Math.max(0, Math.min(selectedIndex, renderedEntries.length - 1));
        renderedRows = [];
        const fragment = documentObject.createDocumentFragment();

        renderedEntries.forEach((entry, index) => {
            const row = documentObject.createElement("div");
            row.id = `tile-switcher-option-${switcherInstanceId}-${index}`;
            row.className = "tile-switcher-row";
            row.setAttribute("role", "option");
            row.setAttribute("aria-selected", String(index === selectedIndex));
            row.dataset.selected = index === selectedIndex ? "true" : "false";

            if (entry.kind === "window") {
                const { record, subtitle } = entry;
                const leadIcon = createShellIcon(documentObject, record.icon, "ui-icon-xs");
                const info = documentObject.createElement("div");
                info.className = "tile-switcher-row-info";

                const titleLine = documentObject.createElement("div");
                titleLine.className = "tile-switcher-row-title";
                const titleText = documentObject.createElement("span");
                titleText.className = "tile-switcher-row-title-text";
                titleText.textContent = record.title;
                titleLine.appendChild(titleText);
                if (entry.isFocused) {
                    const activeBadge = documentObject.createElement("span");
                    activeBadge.className = "tile-switcher-pill tile-switcher-pill-accent";
                    activeBadge.textContent = "Focused";
                    titleLine.appendChild(activeBadge);
                }

                const metaLine = documentObject.createElement("div");
                metaLine.className = "tile-switcher-row-meta";
                const workspace = store.getWorkspace(record.workspaceId);
                const workspaceLabel = workspace?.label
                    ? `WS ${record.workspaceId}: ${workspace.label}`
                    : `WS ${record.workspaceId}`;
                metaLine.textContent = `${workspaceLabel} | ${record.pluginId}`;

                if (subtitle.length > 0) {
                    const subtitleLine = documentObject.createElement("div");
                    subtitleLine.className = "tile-switcher-row-subtitle";
                    subtitleLine.textContent = subtitle;
                    subtitleLine.title = subtitle;
                    info.append(titleLine, subtitleLine, metaLine);
                } else {
                    info.append(titleLine, metaLine);
                }

                const rowActions = documentObject.createElement("div");
                rowActions.className = "tile-switcher-row-actions";

                const moveBtn = documentObject.createElement("button");
                moveBtn.type = "button";
                moveBtn.className = "tile-win-btn";
                moveBtn.title = "Move to next workspace";
                moveBtn.setAttribute("aria-label", "Move to next workspace");
                moveBtn.appendChild(createShellIcon(documentObject, "swap", "ui-icon-xs"));
                moveBtn.addEventListener("click", (event) => {
                    event.stopPropagation();
                    onMoveWindowToNextWorkspace(record.windowId);
                    searchInput.focus?.();
                });

                const closeRowBtn = documentObject.createElement("button");
                closeRowBtn.type = "button";
                closeRowBtn.className = "tile-win-btn tile-window-close-btn";
                closeRowBtn.title = "Close window";
                closeRowBtn.setAttribute("aria-label", `Close ${record.title}`);
                closeRowBtn.appendChild(createShellIcon(documentObject, "close", "ui-icon-xs"));
                closeRowBtn.addEventListener("click", (event) => {
                    event.stopPropagation();
                    onCloseWindow(record.windowId);
                    searchInput.focus?.();
                });

                rowActions.append(moveBtn, closeRowBtn);
                row.append(leadIcon, info, rowActions);
            } else if (entry.kind === "command") {
                renderCommandRow(documentObject, row, entry.command);
            } else {
                const { typeSpec } = entry;
                const leadIcon = createShellIcon(documentObject, typeSpec.icon, "ui-icon-xs");
                const info = documentObject.createElement("div");
                info.className = "tile-switcher-row-info";

                const titleLine = documentObject.createElement("div");
                titleLine.className = "tile-switcher-row-title";
                const titleText = documentObject.createElement("span");
                titleText.className = "tile-switcher-row-title-text";
                titleText.textContent = typeSpec.title;
                titleLine.appendChild(titleText);

                const launchPill = documentObject.createElement("span");
                launchPill.className = "tile-switcher-pill";
                launchPill.textContent = typeSpec.singleton ? "Single window" : "New window";
                titleLine.appendChild(launchPill);

                const metaLine = documentObject.createElement("div");
                metaLine.className = "tile-switcher-row-meta";
                metaLine.textContent = typeSpec.description || typeSpec.pluginId;

                info.append(titleLine, metaLine);
                row.append(leadIcon, info);
            }

            row.addEventListener("mouseenter", () => {
                selectRowIndex(index, false);
            });
            row.addEventListener("click", () => activateEntry(entry));
            renderedRows.push(row);
            fragment.appendChild(row);
        });

        previousSelectedIndex = selectedIndex;
        listHost.replaceChildren(fragment);
        syncActiveDescendant();
    };

    const unsubscribeStore =
        typeof store?.subscribe === "function"
            ? store.subscribe((change) => {
                  if (!isOpen) {
                      return;
                  }
                  const reason = change?.reason ?? "";
                  const effectiveScope = searchInput.value.trim().startsWith(">")
                      ? "commands"
                      : scope;
                  if (
                      reason === "chrome" ||
                      ((reason === "focus" || reason === "window-meta") &&
                          (effectiveScope === "commands" || effectiveScope === "launch"))
                  ) {
                      return;
                  }
                  renderList();
              })
            : () => {};

    backdrop.addEventListener("click", (event) => {
        if (event.target === backdrop) {
            close();
        }
    });

    closeBtn.addEventListener("click", close);
    workspaceScopeBtn.addEventListener("click", () => setScope("workspace"));
    allScopeBtn.addEventListener("click", () => setScope("all"));
    launchScopeBtn.addEventListener("click", () => setScope("launch"));
    commandsScopeBtn.addEventListener("click", () => setScope("commands"));

    searchInput.addEventListener("input", () => {
        selectedIndex = 0;
        syncScopeButtons();
        renderList();
    });

    dialog.addEventListener("keydown", (event) => {
        if (event.defaultPrevented) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            close();
            return;
        }
        if (event.key === "Tab") {
            event.preventDefault();
            const effectiveScope = searchInput.value.trim().startsWith(">") ? "commands" : scope;
            const currentIndex = Math.max(0, SCOPE_ORDER.indexOf(effectiveScope));
            const step = event.shiftKey ? SCOPE_ORDER.length - 1 : 1;
            setScope(SCOPE_ORDER[(currentIndex + step) % SCOPE_ORDER.length]);
            return;
        }
        if (event.key === "ArrowDown" && renderedEntries.length > 0) {
            event.preventDefault();
            selectRowIndex((selectedIndex + 1) % renderedEntries.length, true);
            return;
        }
        if (event.key === "ArrowUp" && renderedEntries.length > 0) {
            event.preventDefault();
            selectRowIndex(
                (selectedIndex - 1 + renderedEntries.length) % renderedEntries.length,
                true
            );
            return;
        }
        if (event.key === "Enter" && renderedEntries[selectedIndex]) {
            if (isButtonEventTarget(event.target)) {
                return;
            }
            event.preventDefault();
            activateEntry(renderedEntries[selectedIndex]);
            return;
        }
        if (
            event.key === "Delete" &&
            renderedEntries[selectedIndex]?.kind === "window" &&
            searchInput.value.length === 0
        ) {
            event.preventDefault();
            onCloseWindow(renderedEntries[selectedIndex].record.windowId);
        }
    });

    return {
        close,
        dispose() {
            unsubscribeStore();
            documentObject.removeEventListener("keydown", handleDocumentKeyDown, true);
            clearAnchorState();
            const wasOpen = isOpen;
            isOpen = false;
            searchInput.setAttribute("aria-expanded", "false");
            searchInput.removeAttribute("aria-activedescendant");
            previousFocusElement = null;
            renderedEntries = [];
            renderedRows = [];
            previousSelectedIndex = -1;
            backdrop.remove();
            if (wasOpen) {
                onOpenStateChange?.(false);
            }
        },
        isOpen: () => isOpen,
        /**
         * Opens the Fast Switcher overlay, anchored beside `anchor` on desktop/tablet when provided
         * or centered when omitted.
         * @param {{ anchor?: HTMLElement | null, initialQuery?: string, initialScope?: string }} [openOptions]
         */
        open(openOptions = {}) {
            if (!isOpen) {
                previousFocusElement = /** @type {HTMLElement | null} */ (
                    documentObject.activeElement ?? null
                );
                documentObject.addEventListener("keydown", handleDocumentKeyDown, true);
            }
            isOpen = true;
            backdrop.hidden = false;
            searchInput.setAttribute("aria-expanded", "true");
            const rawAnchor = openOptions?.anchor ?? null;
            const anchorElement =
                rawAnchor !== null && typeof rawAnchor.getBoundingClientRect === "function"
                    ? rawAnchor
                    : null;
            if (anchorElement) {
                activeAnchorElement = anchorElement;
                applyAnchorPosition(anchorElement);
                if (!resizeBound && typeof globalObject?.addEventListener === "function") {
                    globalObject.addEventListener("resize", handleWindowResize);
                    resizeBound = true;
                }
            } else {
                clearAnchorState();
            }
            onOpenStateChange?.(true);
            searchInput.value =
                typeof openOptions.initialQuery === "string" ? openOptions.initialQuery : "";
            const desiredScope =
                openOptions.initialScope ??
                (searchInput.value.trim().startsWith(">") ? "commands" : "workspace");
            setScope(desiredScope);
            searchInput.focus?.();
        },
    };
}

function createScopeButton(documentObject, label, pressed) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "tile-switcher-scope-btn";
    button.textContent = label;
    button.setAttribute("aria-pressed", String(pressed));
    return button;
}

function isButtonEventTarget(target) {
    if (!target || typeof target !== "object") {
        return false;
    }
    const element = /** @type {HTMLElement} */ (target);
    if (element.tagName === "BUTTON") {
        return true;
    }
    return typeof element.closest === "function" && element.closest("button") !== null;
}

function matchesCommandQuery(command, query) {
    if (!command || typeof command.id !== "string" || !command.id || typeof command.title !== "string" || !command.title) {
        return false;
    }
    if (!query) {
        return true;
    }
    if (
        command.title.toLowerCase().includes(query) ||
        command.id.toLowerCase().includes(query) ||
        (typeof command.category === "string" && command.category.toLowerCase().includes(query)) ||
        (typeof command.description === "string" && command.description.toLowerCase().includes(query)) ||
        (typeof command.pluginId === "string" && command.pluginId.toLowerCase().includes(query))
    ) {
        return true;
    }
    return (
        Array.isArray(command.keywords) &&
        command.keywords.some((keyword) => typeof keyword === "string" && keyword.toLowerCase().includes(query))
    );
}

function renderCommandRow(documentObject, row, command) {
    row.dataset.commandId = command.id;
    const iconName = typeof command.icon === "string" && command.icon.length > 0 ? command.icon : "terminal";
    const leadIcon = createShellIcon(documentObject, iconName, "ui-icon-xs");
    const info = documentObject.createElement("div");
    info.className = "tile-switcher-row-info";

    const titleLine = documentObject.createElement("div");
    titleLine.className = "tile-switcher-row-title";
    const titleText = documentObject.createElement("span");
    titleText.className = "tile-switcher-row-title-text";
    titleText.textContent = command.title;
    titleLine.appendChild(titleText);
    info.appendChild(titleLine);

    const metaParts = [command.category, command.pluginId, command.description]
        .filter((part) => typeof part === "string" && part.trim().length > 0)
        .map((part) => part.trim());
    if (metaParts.length > 0) {
        const metaLine = documentObject.createElement("div");
        metaLine.className = "tile-switcher-row-meta";
        metaLine.textContent = metaParts.join(" | ");
        info.appendChild(metaLine);
    }

    row.append(leadIcon, info);
    if (typeof command.shortcut === "string" && command.shortcut.trim().length > 0) {
        const shortcutBadge = documentObject.createElement("kbd");
        shortcutBadge.className = "tile-kbd";
        shortcutBadge.textContent = command.shortcut.trim();
        row.appendChild(shortcutBadge);
    }
}

/**
 * Normalizes an optional window subtitle for Fast Switcher display and search.
 * Returns an empty string when absent, whitespace-only, or identical to the window title.
 * @param {unknown} rawSubtitle Candidate window subtitle.
 * @param {unknown} rawTitle Window title to deduplicate against.
 * @returns {string}
 */
function resolveWindowSubtitle(rawSubtitle, rawTitle) {
    const normalizedSubtitle = sanitizeLabel(rawSubtitle, MAX_TITLE_LENGTH, "");
    if (normalizedSubtitle.length === 0) {
        return "";
    }
    const normalizedTitle = sanitizeLabel(rawTitle, MAX_TITLE_LENGTH, "");
    return normalizedSubtitle === normalizedTitle ? "" : normalizedSubtitle;
}
