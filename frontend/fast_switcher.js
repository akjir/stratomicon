// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Accessible Fast Switcher overlay (centered command palette on desktop/tablet, thumb-reachable
 * bottom sheet on mobile) for switching open windows, closing/moving windows, and spawning plugins.
 */

import { collectFocusableElements, restoreFocusSafely } from "./shell_dom.js";
import { createShellIcon } from "./shell_icons.js";

/**
 * Creates the Fast Switcher controller.
 * @param {{ documentObject: Document, onCloseWindow: (windowId: string) => void, onFocusWindow: (windowId: string) => void, onMoveWindowToNextWorkspace: (windowId: string) => void, onOpenStateChange?: (open: boolean) => void, onSpawnType: (typeId: string) => void, store: TileWorkspaceStore }} options Switcher dependencies.
 */
export function createFastSwitcher(options) {
    const {
        documentObject,
        onCloseWindow,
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
    /** @type {Array<Record<string, any>>} */
    let renderedEntries = [];
    /** @type {Array<HTMLElement>} */
    let renderedRows = [];
    /** @type {HTMLElement | null} */
    let previousFocusElement = null;

    const backdrop = documentObject.createElement("div");
    backdrop.className = "tile-switcher-backdrop tile-fast-switcher-backdrop";
    backdrop.hidden = true;

    const dialog = documentObject.createElement("section");
    dialog.className = "tile-switcher-dialog";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Fast window switcher");

    const header = documentObject.createElement("div");
    header.className = "tile-switcher-header";

    const searchIcon = createShellIcon(
        documentObject,
        "search",
        "ui-icon-xs tile-switcher-search-icon"
    );
    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "tile-switcher-input";
    searchInput.placeholder = "Switch open window or launch plugin...";
    searchInput.setAttribute("aria-label", "Filter windows and plugins");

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
    scopeBar.append(workspaceScopeBtn, allScopeBtn, launchScopeBtn);

    const listHost = documentObject.createElement("div");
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

    const closeInternal = (restoreFocus) => {
        if (!isOpen) {
            return;
        }
        isOpen = false;
        backdrop.hidden = true;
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
            return;
        }
        const clampedIndex = Math.max(0, Math.min(nextIndex, renderedRows.length - 1));
        selectedIndex = clampedIndex;
        if (previousSelectedIndex === clampedIndex) {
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
    };

    const setScope = (nextScope) => {
        scope = nextScope;
        workspaceScopeBtn.setAttribute("aria-pressed", String(scope === "workspace"));
        allScopeBtn.setAttribute("aria-pressed", String(scope === "all"));
        launchScopeBtn.setAttribute("aria-pressed", String(scope === "launch"));
        selectedIndex = 0;
        renderList();
        if (isOpen) {
            searchInput.focus?.();
        }
    };

    const getLaunchableWindowTypes = () =>
        store.getWindowTypes().filter((typeSpec) => isTypeLaunchable(typeSpec));

    const buildCandidates = () => {
        const query = searchInput.value.trim().toLowerCase();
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

        const filteredWindows = windowRecords
            .filter((record) => {
                if (!query) {
                    return true;
                }
                return (
                    record.title.toLowerCase().includes(query) ||
                    record.pluginId.toLowerCase().includes(query) ||
                    `ws ${record.workspaceId}`.includes(query)
                );
            })
            .map((record) => ({
                isFocused:
                    record.workspaceId === activeWorkspaceId &&
                    activeWorkspace?.focusedWindowId === record.windowId,
                kind: "window",
                record,
            }));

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
        closeInternal(false);
        if (entry.kind === "window") {
            onFocusWindow(entry.record.windowId);
        } else if (entry.kind === "launch") {
            onSpawnType(entry.typeSpec.typeId);
        }
    };

    const renderList = () => {
        renderedEntries = buildCandidates();
        if (renderedEntries.length === 0) {
            renderedRows = [];
            selectedIndex = 0;
            previousSelectedIndex = -1;
            const empty = documentObject.createElement("div");
            empty.className = "tile-switcher-empty";
            empty.textContent =
                scope === "workspace"
                    ? "No open windows in this workspace. Switch to Launch plugin or click a Ribbon icon."
                    : "No matching windows or plugins.";
            listHost.replaceChildren(empty);
            return;
        }
        selectedIndex = Math.max(0, Math.min(selectedIndex, renderedEntries.length - 1));
        renderedRows = [];
        const fragment = documentObject.createDocumentFragment();

        renderedEntries.forEach((entry, index) => {
            const row = documentObject.createElement("div");
            row.className = "tile-switcher-row";
            row.setAttribute("role", "option");
            row.setAttribute("aria-selected", String(index === selectedIndex));
            row.dataset.selected = index === selectedIndex ? "true" : "false";

            if (entry.kind === "window") {
                const { record } = entry;
                const leadIcon = createShellIcon(documentObject, record.icon, "ui-icon-xs");
                const info = documentObject.createElement("div");
                info.className = "tile-switcher-row-info";

                const titleLine = documentObject.createElement("div");
                titleLine.className = "tile-switcher-row-title";
                titleLine.textContent = record.title;
                if (entry.isFocused) {
                    const activeBadge = documentObject.createElement("span");
                    activeBadge.className = "tile-switcher-pill tile-switcher-pill-accent";
                    activeBadge.textContent = "Focused";
                    titleLine.appendChild(activeBadge);
                }

                const metaLine = documentObject.createElement("div");
                metaLine.className = "tile-switcher-row-meta";
                const ws = store.getWorkspace(record.workspaceId);
                const wsLabel = ws?.label
                    ? `WS ${record.workspaceId}: ${ws.label}`
                    : `WS ${record.workspaceId}`;
                metaLine.textContent = `${wsLabel} | ${record.pluginId}`;

                info.append(titleLine, metaLine);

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
            } else {
                const { typeSpec } = entry;
                const leadIcon = createShellIcon(documentObject, typeSpec.icon, "ui-icon-xs");
                const info = documentObject.createElement("div");
                info.className = "tile-switcher-row-info";

                const titleLine = documentObject.createElement("div");
                titleLine.className = "tile-switcher-row-title";
                titleLine.textContent = typeSpec.title;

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
    };

    const unsubscribeStore =
        typeof store?.subscribe === "function"
            ? store.subscribe(() => {
                  if (isOpen) {
                      renderList();
                  }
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

    searchInput.addEventListener("input", () => {
        selectedIndex = 0;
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
            if (event.ctrlKey || event.metaKey) {
                if (renderedEntries.length > 0) {
                    const step = event.shiftKey ? -1 : 1;
                    const nextIndex =
                        (selectedIndex + step + renderedEntries.length) % renderedEntries.length;
                    selectRowIndex(nextIndex, true);
                }
                return;
            }
            const order = ["workspace", "all", "launch"];
            const nextIdx = (order.indexOf(scope) + (event.shiftKey ? 2 : 1)) % order.length;
            setScope(order[nextIdx]);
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
            const wasOpen = isOpen;
            isOpen = false;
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
        open(openOptions = {}) {
            if (!isOpen) {
                previousFocusElement = /** @type {HTMLElement | null} */ (
                    documentObject.activeElement ?? null
                );
                documentObject.addEventListener("keydown", handleDocumentKeyDown, true);
            }
            isOpen = true;
            backdrop.hidden = false;
            onOpenStateChange?.(true);
            searchInput.value = "";
            const desiredScope = openOptions.initialScope ?? "workspace";
            setScope(desiredScope);
            if (openOptions.preselectSecond && renderedEntries.length > 1) {
                selectRowIndex(1, true);
            }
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

function isTypeLaunchable(typeSpec) {
    if (typeof typeSpec.ribbonVisible === "function") {
        try {
            return Boolean(typeSpec.ribbonVisible());
        } catch {
            return false;
        }
    }
    return typeSpec.ribbonVisible !== false;
}
