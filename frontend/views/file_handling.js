// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM File handling settings view mapping known non-`.nom` extensions to active plugins,
 * external OS launch, or built-in fallback while preserving search focus across re-renders.
 */

import { createShellIcon } from "../shared/icons.js";

const HANDLER_EXTERNAL = "external";
const HANDLER_NONE = "none";
const HANDLER_SELECT_SELECTOR = '[data-action="select-file-handler"]';
const MOUNT_STATE_BY_CONTAINER = new WeakMap();

/**
 * Creates the Settings File handling pane controller with transport mutations and disposal guards.
 * @param {{ elements: Record<string, any>, formatError: (error: unknown) => string, onFileHandlersChanged?: (handlers: Array<FileHandlerPreference>) => void, onNotify: (message: string, tone?: string) => void, state: Record<string, any> }} context Pane dependencies.
 * @returns {{ refreshFileHandlers: () => Promise<Array<FileHandlerPreference>>, renderFileHandlers: () => void }}
 */
export function createSettingsFileHandlingController(context) {
    const { elements, formatError, onFileHandlersChanged, onNotify, state } = context;

    const renderFileHandlers = () => {
        if (state.disposed || !elements.fileHandlingListContainer) {
            return;
        }
        renderFileHandlingOverview(elements.fileHandlingListContainer, state.fileHandlers, {
            onSearchChange: (query) => {
                state.fileHandlingSearchQuery = query;
            },
            onSelectHandler: (extension, nextHandler) => {
                void handleSelectFileHandler(extension, nextHandler);
            },
            searchQuery: state.fileHandlingSearchQuery,
        });
    };

    const refreshFileHandlers = async () => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.listFileHandlers !== "function"
        ) {
            return state.fileHandlers;
        }
        try {
            const nextHandlers = await state.transport.listFileHandlers();
            if (state.disposed) {
                return state.fileHandlers;
            }
            state.fileHandlers = nextHandlers;
            renderFileHandlers();
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        }
        return state.fileHandlers;
    };

    const handleSelectFileHandler = async (extension, nextHandler) => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.setFileHandler !== "function"
        ) {
            return;
        }
        try {
            const nextHandlers = await state.transport.setFileHandler(extension, nextHandler);
            if (state.disposed) {
                return;
            }
            state.fileHandlers = nextHandlers;
            renderFileHandlers();
            onFileHandlersChanged?.(state.fileHandlers);
            onNotify(
                formatFileHandlerSelectionNotice(extension, nextHandler, state.fileHandlers),
                "info"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            onNotify(formatError(error), "error");
            await refreshFileHandlers();
        }
    };

    return { refreshFileHandlers, renderFileHandlers };
}

/**
 * Renders the local File handling settings view with extension search and per-extension dropdowns.
 * @param {HTMLElement} container Target pane container.
 * @param {Array<FileHandlerPreference>} entries File handler preference DTOs returned by `listFileHandlers`.
 * @param {{ onSearchChange?: (query: string) => void, onSelectHandler?: (extension: string, handler: string) => void, searchQuery?: string }} [options] Interaction callbacks and query state.
 */
export function renderFileHandlingOverview(container, entries, options = {}) {
    const documentObject = container.ownerDocument;
    const sortedEntries = sortFileHandlingEntries(Array.isArray(entries) ? entries : []);
    const existing = MOUNT_STATE_BY_CONTAINER.get(container) ?? null;

    if (existing !== null && existing.panel.parentNode === container) {
        existing.currentEntries = sortedEntries;
        existing.currentOptions = options;
        if (documentObject.activeElement === existing.searchInput) {
            existing.currentQuery = String(existing.searchInput.value ?? "");
        } else {
            existing.currentQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";
            existing.searchInput.value = existing.currentQuery;
        }
        renderFileHandlingRows(existing.rowList, existing.currentEntries, existing.currentQuery);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const initialQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Choose how Stratomicon opens known non-.nom file types locally. Registered plugins are selected automatically unless set to Open externally or None.";
    fragment.appendChild(intro);

    const panel = documentObject.createElement("div");
    panel.className = "file-handling-panel";

    const searchRow = documentObject.createElement("div");
    searchRow.className = "file-handling-search-row";
    searchRow.appendChild(
        createShellIcon(documentObject, "search", "ui-icon-xs file-handling-search-icon")
    );

    const searchInput = documentObject.createElement("input");
    searchInput.type = "search";
    searchInput.className = "file-handling-search-input";
    searchInput.value = initialQuery;
    searchInput.setAttribute("placeholder", "Search file extensions...");
    searchInput.setAttribute("aria-label", "Search file extensions");
    searchInput.setAttribute("data-action", "search-file-handlers");
    searchRow.appendChild(searchInput);
    panel.appendChild(searchRow);

    const rowList = documentObject.createElement("div");
    rowList.className = "file-handling-row-list";
    panel.appendChild(rowList);

    const mountState = {
        currentEntries: sortedEntries,
        currentOptions: options,
        currentQuery: initialQuery,
        panel,
        rowList,
        searchInput,
    };

    rowList.addEventListener("change", (event) => {
        const targetElement = /** @type {HTMLElement | null} */ (event.target);
        const selectElement = /** @type {HTMLSelectElement | null} */ (
            targetElement?.closest?.(HANDLER_SELECT_SELECTOR) ?? null
        );
        if (selectElement === null || selectElement.tagName !== "SELECT") {
            return;
        }
        const extension = selectElement.getAttribute("data-extension");
        const onSelectHandler = mountState.currentOptions?.onSelectHandler;
        if (
            typeof extension === "string" &&
            extension.length > 0 &&
            typeof onSelectHandler === "function"
        ) {
            onSelectHandler(extension, String(selectElement.value ?? HANDLER_NONE));
        }
    });

    searchInput.addEventListener("input", () => {
        mountState.currentQuery = String(searchInput.value ?? "");
        const onSearchChange = mountState.currentOptions?.onSearchChange;
        if (typeof onSearchChange === "function") {
            onSearchChange(mountState.currentQuery);
        }
        renderFileHandlingRows(rowList, mountState.currentEntries, mountState.currentQuery);
    });

    renderFileHandlingRows(rowList, mountState.currentEntries, mountState.currentQuery);
    fragment.appendChild(panel);
    container.replaceChildren(fragment);
    MOUNT_STATE_BY_CONTAINER.set(container, mountState);
}

/**
 * Appends one `<option>` element to a `<select>` control.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLSelectElement} selectElement Target select control.
 * @param {string} value Option value string.
 * @param {string} label Visible Sentence-case option label.
 * @param {boolean} isSelected True when this option matches the effective handler.
 */
function appendSelectOption(documentObject, selectElement, value, label, isSelected) {
    const option = documentObject.createElement("option");
    option.value = value;
    option.textContent = label;
    if (isSelected) {
        option.selected = true;
    }
    selectElement.appendChild(option);
}

/**
 * Builds one compact extension row with its themed handler dropdown.
 * @param {Document} documentObject DOM document factory.
 * @param {FileHandlerPreference} entry Normalized `FileHandlerPreferenceDto`.
 * @returns {HTMLElement}
 */
function buildFileHandlingRow(documentObject, entry) {
    const row = documentObject.createElement("div");
    row.className = "file-handling-row";
    row.setAttribute("data-extension", entry.extension);

    const extensionLabel = documentObject.createElement("span");
    extensionLabel.className = "file-handling-extension";
    extensionLabel.textContent = entry.extension;
    row.appendChild(extensionLabel);

    const selectElement = documentObject.createElement("select");
    selectElement.className = "select-input file-handling-select";
    selectElement.setAttribute("data-action", "select-file-handler");
    selectElement.setAttribute("data-extension", entry.extension);
    selectElement.setAttribute("aria-label", `Handler for ${entry.extension} files`);

    const effectiveValue = resolveEffectiveOptionValue(entry);
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    for (const pluginOption of availablePlugins) {
        const pluginLabel = pluginOption.pluginName || pluginOption.pluginId;
        appendSelectOption(
            documentObject,
            selectElement,
            pluginOption.handlerId,
            pluginLabel,
            effectiveValue === pluginOption.handlerId
        );
    }
    appendSelectOption(
        documentObject,
        selectElement,
        HANDLER_EXTERNAL,
        "Open externally",
        effectiveValue === HANDLER_EXTERNAL
    );
    appendSelectOption(
        documentObject,
        selectElement,
        HANDLER_NONE,
        "None",
        effectiveValue === HANDLER_NONE
    );
    selectElement.value = effectiveValue;

    row.appendChild(selectElement);
    return row;
}

/**
 * Formats a concise Sentence-case notice after updating a file extension handler.
 * @param {string} extension Normalized lowercase extension.
 * @param {string} nextHandler Selected handler value.
 * @param {Array<FileHandlerPreference>} entries Refreshed preference entries.
 * @returns {string}
 */
function formatFileHandlerSelectionNotice(extension, nextHandler, entries) {
    if (nextHandler === HANDLER_EXTERNAL) {
        return `Set ${extension} files to open externally.`;
    }
    if (nextHandler === HANDLER_NONE) {
        return `Set ${extension} files to use built-in fallback.`;
    }
    const matchingEntry = entries.find((entry) => entry.extension === extension) ?? null;
    const pluginOption =
        matchingEntry?.availablePlugins?.find((option) => option.handlerId === nextHandler) ?? null;
    if (pluginOption) {
        return `Set ${extension} files to open with ${pluginOption.pluginName || pluginOption.pluginId}.`;
    }
    return `Updated file handler for ${extension}.`;
}

/**
 * Returns true when `entry` matches the case-insensitive extension or plugin-name search query.
 * @param {FileHandlerPreference} entry Normalized `FileHandlerPreferenceDto`.
 * @param {string} normalizedQuery Trimmed lowercase search query.
 * @returns {boolean}
 */
function matchesFileHandlingQuery(entry, normalizedQuery) {
    if (normalizedQuery.length === 0) {
        return true;
    }
    if (String(entry.extension ?? "").toLowerCase().includes(normalizedQuery)) {
        return true;
    }
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    for (const pluginOption of availablePlugins) {
        const pluginName = String(pluginOption.pluginName ?? "").toLowerCase();
        const pluginId = String(pluginOption.pluginId ?? "").toLowerCase();
        if (pluginName.includes(normalizedQuery) || pluginId.includes(normalizedQuery)) {
            return true;
        }
    }
    return false;
}

/**
 * Renders filtered extension rows or a concise empty state inside `rowList`.
 * @param {HTMLElement} rowList Row container element.
 * @param {Array<FileHandlerPreference>} entries Alphabetically sorted file handler preference entries.
 * @param {string} query Current search input text.
 */
function renderFileHandlingRows(rowList, entries, query) {
    const documentObject = rowList.ownerDocument;
    const normalizedQuery = String(query ?? "").trim().toLowerCase();
    const fragment = documentObject.createDocumentFragment();
    let matchCount = 0;

    for (const entry of entries) {
        if (!matchesFileHandlingQuery(entry, normalizedQuery)) {
            continue;
        }
        fragment.appendChild(buildFileHandlingRow(documentObject, entry));
        matchCount += 1;
    }

    if (matchCount === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note file-handling-empty";
        empty.textContent =
            entries.length === 0
                ? "No configurable file extensions available."
                : "No matching file extensions.";
        rowList.replaceChildren(empty);
        return;
    }

    rowList.replaceChildren(fragment);
}

/**
 * Resolves the active `<select>` value matching an entry's effective handler.
 * @param {FileHandlerPreference} entry Normalized `FileHandlerPreferenceDto`.
 * @returns {string}
 */
function resolveEffectiveOptionValue(entry) {
    const candidate = String(entry.effectiveHandler ?? HANDLER_NONE);
    if (candidate === HANDLER_EXTERNAL || candidate === HANDLER_NONE) {
        return candidate;
    }
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    for (const pluginOption of availablePlugins) {
        if (pluginOption.handlerId === candidate) {
            return candidate;
        }
    }
    return HANDLER_NONE;
}

/**
 * Sorts file handler preference entries alphabetically by extension.
 * @param {Array<FileHandlerPreference>} entries Raw preference list.
 * @returns {Array<FileHandlerPreference>}
 */
function sortFileHandlingEntries(entries) {
    return [...entries].sort((left, right) =>
        String(left.extension ?? "").localeCompare(String(right.extension ?? ""), undefined, {
            sensitivity: "base",
        })
    );
}
