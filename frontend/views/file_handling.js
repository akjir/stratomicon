// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Files & links` settings view mapping external links/local paths and known non-`.nom`
 * vault extensions to active plugins, OS handlers, or None while preserving search focus across
 * re-renders.
 */

import {
    createBadge,
    createCard,
    createEmptyState,
    createSearchInput,
    createSelect,
} from "../stratomicon-ui/components.js";
import { preserveScrollPosition } from "../stratomicon-ui/dom_helpers.js";

const HANDLER_EXTERNAL = "external";
const HANDLER_NONE = "none";
const HANDLER_SELECT_SELECTOR = '[data-action="select-file-handler"]';
const LINK_HANDLER_SELECT_SELECTOR = '[data-action="select-link-handler"]';
const LINK_TARGET_ORDER = Object.freeze(["url", "local_path"]);
const MOUNT_STATE_BY_CONTAINER = new WeakMap();

/**
 * Creates the Settings `Files & links` pane controller with transport mutations and disposal guards.
 * @param {{
 *   elements: Record<string, any>,
 *   formatError: (error: unknown) => string,
 *   onFileHandlersChanged?: (handlers: Array<FileHandlerPreference>) => void,
 *   onLinkHandlersChanged?: (handlers: Array<LinkHandlerPreference>) => void,
 *   onLinkHandlersSync?: (handlers: Array<LinkHandlerPreference>) => void,
 *   onNotify: (message: string, tone?: string) => void,
 *   state: Record<string, any>,
 * }} context Pane dependencies.
 * @returns {{ invalidateRefresh: () => void, refreshFileHandlers: () => Promise<Array<FileHandlerPreference>>, refreshLinkHandlers: () => Promise<Array<LinkHandlerPreference>>, renderFileHandlers: () => void }}
 */
export function createSettingsFileHandlingController(context) {
    const {
        elements,
        formatError,
        onFileHandlersChanged,
        onLinkHandlersChanged,
        onLinkHandlersSync,
        onNotify,
        state,
    } = context;

    let refreshGeneration = 0;

    const invalidateRefresh = () => {
        refreshGeneration += 1;
    };

    const renderFileHandlers = () => {
        if (state.disposed || !elements.fileHandlingListContainer) {
            return;
        }
        renderFileHandlingOverview(elements.fileHandlingListContainer, state.fileHandlers, {
            linkHandlers: state.linkHandlers,
            onSearchChange: (query) => {
                state.fileHandlingSearchQuery = query;
            },
            onSelectHandler: (extension, nextHandler) => {
                void handleSelectFileHandler(extension, nextHandler);
            },
            onSelectLinkHandler: (target, nextHandler) => {
                void handleSelectLinkHandler(target, nextHandler);
            },
            searchQuery: state.fileHandlingSearchQuery,
        });
    };

    const refreshLinkHandlers = async () => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.listLinkHandlers !== "function"
        ) {
            return state.linkHandlers;
        }
        try {
            const nextLinkHandlers = await state.transport.listLinkHandlers();
            if (state.disposed) {
                return state.linkHandlers;
            }
            state.linkHandlers = Array.isArray(nextLinkHandlers) ? nextLinkHandlers : [];
            onLinkHandlersSync?.(state.linkHandlers);
            renderFileHandlers();
        } catch (error) {
            if (!state.disposed) {
                onNotify(formatError(error), "error");
            }
        }
        return state.linkHandlers;
    };

    const refreshFileHandlers = async () => {
        if (state.disposed || !state.transport) {
            return state.fileHandlers;
        }
        const canListFiles = typeof state.transport.listFileHandlers === "function";
        const canListLinks = typeof state.transport.listLinkHandlers === "function";
        if (!canListFiles && !canListLinks) {
            return state.fileHandlers;
        }
        refreshGeneration += 1;
        const generation = refreshGeneration;
        const savedVaultKey = state.vaultContextKey ?? null;
        const savedVaultRevision = state.vaultContextRevision ?? 0;
        const isStaleRefresh = () =>
            state.disposed ||
            generation !== refreshGeneration ||
            (state.vaultContextKey ?? null) !== savedVaultKey ||
            (state.vaultContextRevision ?? 0) !== savedVaultRevision;
        try {
            const [nextHandlers, nextLinkHandlers] = await Promise.all([
                canListFiles ? state.transport.listFileHandlers() : Promise.resolve(null),
                canListLinks ? state.transport.listLinkHandlers() : Promise.resolve(null),
            ]);
            if (isStaleRefresh()) {
                return state.fileHandlers;
            }
            if (Array.isArray(nextHandlers)) {
                state.fileHandlers = nextHandlers;
            }
            if (Array.isArray(nextLinkHandlers)) {
                state.linkHandlers = nextLinkHandlers;
                onLinkHandlersSync?.(state.linkHandlers);
            }
            renderFileHandlers();
        } catch (error) {
            if (!isStaleRefresh()) {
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

    const handleSelectLinkHandler = async (target, nextHandler) => {
        if (
            state.disposed ||
            !state.transport ||
            typeof state.transport.setLinkHandler !== "function"
        ) {
            return;
        }
        try {
            const nextLinkHandlers = await state.transport.setLinkHandler(target, nextHandler);
            if (state.disposed) {
                return;
            }
            state.linkHandlers = Array.isArray(nextLinkHandlers) ? nextLinkHandlers : [];
            renderFileHandlers();
            onLinkHandlersSync?.(state.linkHandlers);
            onLinkHandlersChanged?.(state.linkHandlers);
            onNotify(
                formatLinkHandlerSelectionNotice(target, nextHandler, state.linkHandlers),
                "info"
            );
        } catch (error) {
            if (state.disposed) {
                return;
            }
            onNotify(formatError(error), "error");
            await refreshLinkHandlers();
        }
    };

    return { invalidateRefresh, refreshFileHandlers, refreshLinkHandlers, renderFileHandlers };
}

/**
 * Renders the local `Files & links` settings view with external link handlers above
 * searchable vault file extension dropdowns.
 * @param {HTMLElement} container Target pane container.
 * @param {Array<FileHandlerPreference>} entries File handler preference DTOs returned by `listFileHandlers`.
 * @param {{
 *   linkHandlers?: Array<LinkHandlerPreference>,
 *   onSearchChange?: (query: string) => void,
 *   onSelectHandler?: (extension: string, handler: string) => void,
 *   onSelectLinkHandler?: (target: LinkTargetKind, handler: string) => void,
 *   searchQuery?: string,
 * }} [options] Interaction callbacks, link preferences, and query state.
 */
export function renderFileHandlingOverview(container, entries, options = {}) {
    const documentObject = container.ownerDocument;
    const sortedEntries = sortFileHandlingEntries(Array.isArray(entries) ? entries : []);
    const sortedLinkEntries = sortLinkHandlingEntries(
        Array.isArray(options.linkHandlers) ? options.linkHandlers : []
    );
    const existing = MOUNT_STATE_BY_CONTAINER.get(container) ?? null;

    if (existing !== null && existing.fileSection.parentNode === container) {
        preserveScrollPosition(container, () => {
            const capturedFocus = captureFocusedFileHandlingControl(
                existing.linkRowList,
                existing.rowList,
                documentObject
            );
            existing.currentEntries = sortedEntries;
            existing.currentLinkEntries = sortedLinkEntries;
            existing.currentOptions = options;
            if (documentObject.activeElement === existing.searchInput) {
                existing.currentQuery = String(existing.searchInput.value ?? "");
            } else {
                existing.currentQuery =
                    typeof options.searchQuery === "string" ? options.searchQuery : "";
                existing.searchControl.setValue(existing.currentQuery);
            }
            syncLinkHandlingSection(
                existing.linkSection,
                existing.linkRowList,
                existing.currentLinkEntries
            );
            renderFileHandlingRows(
                existing.rowList,
                existing.currentEntries,
                existing.currentQuery
            );
            restoreFocusedFileHandlingControl(
                existing.linkRowList,
                existing.rowList,
                capturedFocus
            );
        });
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const initialQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";

    const linkSection = documentObject.createElement("section");
    linkSection.className = "file-handling-section link-handling-section";
    linkSection.setAttribute("data-section", "link-handling");

    const linkHeaderRow = documentObject.createElement("div");
    linkHeaderRow.className = "settings-label-row";
    const linkHeading = documentObject.createElement("h4");
    linkHeading.className = "file-handling-section-title";
    linkHeading.textContent = "External links and local paths";
    const linkScopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "device" },
        className: "settings-scope-badge",
        label: "This device",
    });
    linkHeaderRow.append(linkHeading, linkScopeBadge);
    linkSection.appendChild(linkHeaderRow);

    const linkIntro = documentObject.createElement("p");
    linkIntro.className = "muted-note file-handling-intro";
    linkIntro.textContent =
        "Choose how Stratomicon opens web URLs and local paths clicked in documents. Local paths reveal items in your OS file manager without executing files.";
    linkSection.appendChild(linkIntro);

    const linkRowList = documentObject.createElement("div");
    linkRowList.className = "file-handling-row-list";
    const linkPanel = createCard(documentObject, {
        children: linkRowList,
        className: "file-handling-panel",
        padding: "none",
    });
    linkSection.appendChild(linkPanel);
    fragment.appendChild(linkSection);

    const fileSection = documentObject.createElement("section");
    fileSection.className = "file-handling-section";
    fileSection.setAttribute("data-section", "file-handling");

    const fileHeaderRow = documentObject.createElement("div");
    fileHeaderRow.className = "settings-label-row";
    const fileHeading = documentObject.createElement("h4");
    fileHeading.className = "file-handling-section-title";
    fileHeading.textContent = "Vault file extensions";
    const fileScopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "device" },
        className: "settings-scope-badge",
        label: "This device",
    });
    fileHeaderRow.append(fileHeading, fileScopeBadge);
    fileSection.appendChild(fileHeaderRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Choose how Stratomicon opens known non-.nom file types locally. Registered plugins are selected automatically unless set to Open externally or None.";
    fileSection.appendChild(intro);

    const searchRow = documentObject.createElement("div");
    searchRow.className = "settings-search-row file-handling-search-row";
    const rowList = documentObject.createElement("div");
    rowList.className = "file-handling-row-list";
    const searchControl = createSearchInput(documentObject, {
        ariaLabel: "Search file extensions",
        className: "settings-search-control file-handling-search-control",
        onInput: (nextQuery) => {
            mountState.currentQuery = String(nextQuery ?? "");
            const onSearchChange = mountState.currentOptions?.onSearchChange;
            if (typeof onSearchChange === "function") {
                onSearchChange(mountState.currentQuery);
            }
            preserveScrollPosition(container, () => {
                renderFileHandlingRows(rowList, mountState.currentEntries, mountState.currentQuery);
            });
        },
        placeholder: "Search file extensions...",
        size: "sm",
        value: initialQuery,
    });
    const searchInput = searchControl.input;
    searchInput.setAttribute("data-action", "search-file-handlers");
    searchInput.classList.add("settings-search-input", "file-handling-search-input");
    searchRow.appendChild(searchControl.root);

    const panel = createCard(documentObject, {
        children: [searchRow, rowList],
        className: "file-handling-panel",
        padding: "none",
    });
    fileSection.appendChild(panel);
    fragment.appendChild(fileSection);

    const mountState = {
        currentEntries: sortedEntries,
        currentLinkEntries: sortedLinkEntries,
        currentOptions: options,
        currentQuery: initialQuery,
        fileSection,
        linkRowList,
        linkSection,
        panel,
        rowList,
        searchControl,
        searchInput,
    };

    linkRowList.addEventListener("change", (event) => {
        const targetElement = /** @type {HTMLElement | null} */ (event.target);
        const selectElement = /** @type {HTMLSelectElement | null} */ (
            targetElement?.closest?.(LINK_HANDLER_SELECT_SELECTOR) ?? null
        );
        if (selectElement === null || selectElement.tagName !== "SELECT") {
            return;
        }
        const targetKind = selectElement.getAttribute("data-target");
        const onSelectLinkHandler = mountState.currentOptions?.onSelectLinkHandler;
        if (
            (targetKind === "url" || targetKind === "local_path") &&
            typeof onSelectLinkHandler === "function"
        ) {
            onSelectLinkHandler(targetKind, String(selectElement.value ?? HANDLER_EXTERNAL));
        }
    });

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

    syncLinkHandlingSection(linkSection, linkRowList, mountState.currentLinkEntries);
    renderFileHandlingRows(rowList, mountState.currentEntries, mountState.currentQuery);
    preserveScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
    MOUNT_STATE_BY_CONTAINER.set(container, mountState);
}

/**
 * Builds one compact extension row with its themed handler dropdown.
 * @param {Document} documentObject DOM document factory.
 * @param {FileHandlerPreference} entry Normalized `FileHandlerPreferenceDto`.
 * @returns {HTMLElement}
 */
function buildFileHandlingRow(documentObject, entry) {
    const row = documentObject.createElement("div");
    row.className = "settings-panel-row file-handling-row";
    row.setAttribute("data-extension", entry.extension);

    const extensionLabel = documentObject.createElement("span");
    extensionLabel.className = "file-handling-extension";
    extensionLabel.textContent = entry.extension;
    row.appendChild(extensionLabel);

    const effectiveValue = resolveEffectiveOptionValue(entry, HANDLER_NONE);
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    const options = [
        ...availablePlugins.map((pluginOption) => ({
            label: pluginOption.pluginName || pluginOption.pluginId,
            value: pluginOption.handlerId,
        })),
        { label: "Open externally", value: HANDLER_EXTERNAL },
        { label: "None", value: HANDLER_NONE },
    ];
    const selectElement = createSelect(documentObject, {
        ariaLabel: `Handler for ${entry.extension} files`,
        attrs: {
            "data-action": "select-file-handler",
            "data-extension": entry.extension,
        },
        className: "select-input file-handling-select",
        options,
        value: effectiveValue,
    });

    row.appendChild(selectElement);
    return row;
}

/**
 * Builds one link target row (`url` or `local_path`) with its themed handler dropdown.
 * @param {Document} documentObject DOM document factory.
 * @param {LinkHandlerPreference} entry Normalized `LinkHandlerPreferenceDto`.
 * @returns {HTMLElement}
 */
function buildLinkHandlingRow(documentObject, entry) {
    const row = documentObject.createElement("div");
    row.className = "settings-panel-row link-handling-row";
    row.setAttribute("data-target", entry.target);

    const isUrl = entry.target === "url";
    const targetLabel = documentObject.createElement("span");
    targetLabel.className = "link-handling-target";
    targetLabel.textContent = isUrl ? "Web URLs (http, https)" : "Local paths";
    row.appendChild(targetLabel);

    const effectiveValue = resolveEffectiveOptionValue(entry, HANDLER_EXTERNAL);
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    const options = [
        ...availablePlugins.map((pluginOption) => ({
            label: pluginOption.pluginName || pluginOption.pluginId,
            value: pluginOption.handlerId,
        })),
        { label: isUrl ? "OS browser" : "OS file manager", value: HANDLER_EXTERNAL },
        { label: "None", value: HANDLER_NONE },
    ];
    const selectElement = createSelect(documentObject, {
        ariaLabel: isUrl ? "Handler for web URLs" : "Handler for local paths",
        attrs: {
            "data-action": "select-link-handler",
            "data-target": entry.target,
        },
        className: "select-input file-handling-select link-handling-select",
        options,
        value: effectiveValue,
    });

    row.appendChild(selectElement);
    return row;
}

/**
 * Captures identity metadata for a focused handler `<select>` inside File or Link handling rows.
 * @param {HTMLElement} linkRowList Link handler rows container.
 * @param {HTMLElement} rowList Extension handler rows container.
 * @param {Document} documentObject Owning document.
 * @returns {{ action: string, keyAttr: "data-extension" | "data-target", keyValue: string } | null}
 */
function captureFocusedFileHandlingControl(linkRowList, rowList, documentObject) {
    const activeElement = /** @type {HTMLElement | null} */ (documentObject?.activeElement ?? null);
    if (!activeElement) {
        return null;
    }
    const inFileRows = typeof rowList.contains === "function" && rowList.contains(activeElement);
    const inLinkRows =
        !inFileRows &&
        typeof linkRowList.contains === "function" &&
        linkRowList.contains(activeElement);
    if (!inFileRows && !inLinkRows) {
        return null;
    }
    const action = activeElement.getAttribute?.("data-action") ?? "";
    if (action === "select-file-handler") {
        const extension = activeElement.getAttribute?.("data-extension") ?? "";
        return extension.length > 0 ? { action, keyAttr: "data-extension", keyValue: extension } : null;
    }
    if (action === "select-link-handler") {
        const target = activeElement.getAttribute?.("data-target") ?? "";
        return target.length > 0 ? { action, keyAttr: "data-target", keyValue: target } : null;
    }
    return null;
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
 * Formats a concise Sentence-case notice after updating an external link handler.
 * @param {LinkTargetKind} target Link target identifier (`"url"` or `"local_path"`).
 * @param {string} nextHandler Selected handler value.
 * @param {Array<LinkHandlerPreference>} entries Refreshed link preference entries.
 * @returns {string}
 */
function formatLinkHandlerSelectionNotice(target, nextHandler, entries) {
    const isUrl = target === "url";
    const subject = isUrl ? "web URLs" : "local paths";
    if (nextHandler === HANDLER_EXTERNAL) {
        return isUrl
            ? "Set web URLs to open in the OS browser."
            : "Set local paths to reveal in the OS file manager.";
    }
    if (nextHandler === HANDLER_NONE) {
        return `Disabled opening ${subject}.`;
    }
    const matchingEntry = entries.find((entry) => entry.target === target) ?? null;
    const pluginOption =
        matchingEntry?.availablePlugins?.find((option) => option.handlerId === nextHandler) ?? null;
    if (pluginOption) {
        return `Set ${subject} to open with ${pluginOption.pluginName || pluginOption.pluginId}.`;
    }
    return `Updated handler for ${subject}.`;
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
        rowList.replaceChildren(
            createEmptyState(documentObject, {
                className: "skit-empty-state-compact file-handling-empty",
                description:
                    entries.length === 0
                        ? "No configurable file extensions available."
                        : "No matching file extensions.",
                title: "",
            })
        );
        return;
    }

    rowList.replaceChildren(fragment);
}

/**
 * Resolves the active `<select>` value matching an entry's effective handler.
 * @param {{ availablePlugins?: Array<{ handlerId: string }>, effectiveHandler?: string }} entry Normalized handler preference entry.
 * @param {string} fallbackHandler Default handler token when no plugin matches.
 * @returns {string}
 */
function resolveEffectiveOptionValue(entry, fallbackHandler) {
    const candidate = String(entry.effectiveHandler ?? fallbackHandler);
    if (candidate === HANDLER_EXTERNAL || candidate === HANDLER_NONE) {
        return candidate;
    }
    const availablePlugins = Array.isArray(entry.availablePlugins) ? entry.availablePlugins : [];
    for (const pluginOption of availablePlugins) {
        if (pluginOption.handlerId === candidate) {
            return candidate;
        }
    }
    return fallbackHandler;
}

/**
 * Restores focus to a replaced File or Link handler `<select>` using `{ preventScroll: true }`.
 * @param {HTMLElement} linkRowList Link handler rows container.
 * @param {HTMLElement} rowList Extension handler rows container.
 * @param {{ action: string, keyAttr: "data-extension" | "data-target", keyValue: string } | null} capturedFocus Captured select descriptor.
 */
function restoreFocusedFileHandlingControl(linkRowList, rowList, capturedFocus) {
    if (capturedFocus === null) {
        return;
    }
    const host = capturedFocus.keyAttr === "data-target" ? linkRowList : rowList;
    const selector =
        capturedFocus.keyAttr === "data-target"
            ? LINK_HANDLER_SELECT_SELECTOR
            : HANDLER_SELECT_SELECTOR;
    if (typeof host.querySelectorAll !== "function") {
        return;
    }
    for (const candidate of host.querySelectorAll(selector)) {
        const element = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (
            !element.disabled &&
            element.getAttribute(capturedFocus.keyAttr) === capturedFocus.keyValue &&
            typeof element.focus === "function"
        ) {
            element.focus({ preventScroll: true });
            return;
        }
    }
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

/**
 * Sorts link handler preference entries in canonical UI order (`url`, then `local_path`).
 * @param {Array<LinkHandlerPreference>} entries Raw link preference list.
 * @returns {Array<LinkHandlerPreference>}
 */
function sortLinkHandlingEntries(entries) {
    return [...entries]
        .filter((entry) => entry && (entry.target === "url" || entry.target === "local_path"))
        .sort((left, right) => {
            const leftIndex = LINK_TARGET_ORDER.indexOf(left.target);
            const rightIndex = LINK_TARGET_ORDER.indexOf(right.target);
            return leftIndex - rightIndex;
        });
}

/**
 * Shows or hides the external link handling section and renders its rows.
 * @param {HTMLElement} linkSection Outer link-handling section container.
 * @param {HTMLElement} linkRowList Row list element inside `linkSection`.
 * @param {Array<LinkHandlerPreference>} linkEntries Sorted link preference entries.
 */
function syncLinkHandlingSection(linkSection, linkRowList, linkEntries) {
    if (linkEntries.length === 0) {
        linkSection.hidden = true;
        linkRowList.replaceChildren();
        return;
    }
    linkSection.hidden = false;
    const documentObject = linkRowList.ownerDocument;
    const fragment = documentObject.createDocumentFragment();
    for (const entry of linkEntries) {
        fragment.appendChild(buildLinkHandlingRow(documentObject, entry));
    }
    linkRowList.replaceChildren(fragment);
}
