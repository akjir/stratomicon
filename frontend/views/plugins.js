// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM unified Plugins settings panel with global policy switches, focus-preserving search
 * filtering, alphabetical sorting, and expandable plugin rows.
 */

import {
    createBadge,
    createBanner,
    createButton,
    createCard,
    createEmptyState,
    createSearchInput,
} from "../stratomicon-ui/components.js";
import { preserveScrollPosition } from "../stratomicon-ui/dom_helpers.js";
import {
    CODE_AUDITABILITY_LABELS,
    EXECUTION_MODEL_LABELS,
    ISOLATION_LEVEL_LABELS,
    STATUS_LABELS,
    WASM_MODE_LABELS,
    buildPluginRowCard,
    buildToggleSwitch,
    collectHandlerExtensions,
    formatWasmMode,
    resolvePluginTrustProfile,
} from "./plugins_card.js";

const MOUNT_STATE_BY_CONTAINER = new WeakMap();

/**
 * Normalizes optional external plugin load failure arrays into clean validated entries.
 * @param {ReadonlyArray<ExternalPluginLoadError> | null | undefined} rawErrors Failed external package diagnostics.
 * @returns {Array<ExternalPluginLoadError>}
 */
export function normalizeExternalPluginErrors(rawErrors) {
    if (!Array.isArray(rawErrors)) {
        return [];
    }
    /** @type {Array<ExternalPluginLoadError>} */
    const normalized = [];
    for (const item of rawErrors) {
        if (!item || typeof item !== "object") {
            continue;
        }
        const candidateName =
            typeof item.candidateName === "string" ? item.candidateName.trim() : "";
        const reason = typeof item.reason === "string" ? item.reason.trim() : "";
        if (candidateName.length === 0 || reason.length === 0) {
            continue;
        }
        const errorCode =
            typeof item.errorCode === "string" && item.errorCode.trim().length > 0
                ? item.errorCode.trim()
                : "plugin_error";
        const pluginId =
            typeof item.pluginId === "string" && item.pluginId.trim().length > 0
                ? item.pluginId.trim()
                : null;
        const version =
            typeof item.version === "string" && item.version.trim().length > 0
                ? item.version.trim()
                : null;
        normalized.push({
            candidateName,
            errorCode,
            pluginId,
            reason,
            version,
        });
    }
    return normalized;
}

/**
 * Normalizes optional runtime error inputs (`Map` or plain object) into a clean `Map<string, string>`.
 * @param {Map<string, string> | Record<string, string> | null | undefined} rawErrors Per-plugin runtime error messages.
 * @returns {Map<string, string>}
 */
export function normalizeRuntimeErrorsMap(rawErrors) {
    /** @type {Map<string, string>} */
    const normalized = new Map();
    if (rawErrors instanceof Map) {
        for (const [pluginId, rawMessage] of rawErrors.entries()) {
            if (typeof pluginId === "string" && pluginId.length > 0) {
                const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
                if (message.length > 0) {
                    normalized.set(pluginId, message);
                }
            }
        }
        return normalized;
    }
    if (rawErrors && typeof rawErrors === "object") {
        for (const [pluginId, rawMessage] of Object.entries(rawErrors)) {
            if (pluginId.length > 0 && Object.hasOwn(rawErrors, pluginId)) {
                const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
                if (message.length > 0) {
                    normalized.set(pluginId, message);
                }
            }
        }
    }
    return normalized;
}

/**
 * Renders the unified Plugins settings pane with top policy switches, search bar, and expandable rows.
 * @param {HTMLElement} container Target panel container.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptor DTOs returned by `listPlugins`.
 * @param {{ allowExternalPlugins?: boolean, expandedPluginIds?: Set<string>, externalPluginErrors?: ReadonlyArray<ExternalPluginLoadError> | null, externalPluginsPath?: string | null, globalWasmEnabled: boolean, onOpenPluginSettings?: (tabId: string) => void, onReloadPlugins?: (() => void) | null, onSearchChange?: (query: string) => void, onSetHostPermissions?: (pluginId: string, permissions: Array<string>) => void, onToggleAllowExternal?: (allowed: boolean) => void, onToggleExpanded?: (pluginId: string, expanded: boolean) => void, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onToggleGlobalWasm: (enabled: boolean) => void, onTogglePluginEnabled?: (pluginId: string, enabled: boolean) => void, pluginSettingsTabIds?: Map<string, string>, runtimeErrors?: Map<string, string> | Record<string, string> | null, searchQuery?: string }} options Interaction callbacks and policy state.
 */
export function renderPluginsOverview(container, plugins, options) {
    const documentObject = container.ownerDocument;
    const allowExternalPlugins = Boolean(options.allowExternalPlugins);
    const externalPluginErrors = normalizeExternalPluginErrors(options.externalPluginErrors);
    const externalPluginsPath =
        typeof options.externalPluginsPath === "string" &&
        options.externalPluginsPath.trim().length > 0
            ? options.externalPluginsPath.trim()
            : null;
    const globalWasmEnabled = Boolean(options.globalWasmEnabled);
    const expandedPluginIds =
        options.expandedPluginIds instanceof Set ? options.expandedPluginIds : new Set();
    const sortedPlugins = sortPluginsAlphabetically(Array.isArray(plugins) ? plugins : []);
    const normalizedRuntimeErrors = normalizeRuntimeErrorsMap(options.runtimeErrors);
    /** @type {Map<string, string>} */
    const pluginNamesById = new Map();
    for (const plugin of sortedPlugins) {
        if (typeof plugin?.id === "string" && plugin.id.length > 0) {
            pluginNamesById.set(plugin.id, plugin.name || plugin.id);
        }
    }

    const rowOptions = {
        allowExternalPlugins,
        expandedPluginIds,
        onOpenPluginSettings: options.onOpenPluginSettings ?? null,
        onSetHostPermissions: options.onSetHostPermissions ?? null,
        onToggleExpanded: options.onToggleExpanded ?? null,
        onToggleExternalApproval: options.onToggleExternalApproval,
        onTogglePluginEnabled: options.onTogglePluginEnabled ?? null,
        pluginNamesById,
        pluginSettingsTabIds: options.pluginSettingsTabIds ?? null,
        runtimeErrors: normalizedRuntimeErrors,
    };

    const policyState = {
        allowExternalPlugins,
        externalPluginsPath,
        globalWasmEnabled,
        onToggleAllowExternal: options.onToggleAllowExternal ?? null,
        onToggleGlobalWasm: options.onToggleGlobalWasm,
    };
    const nextPolicySignature = buildPolicySignature(policyState);

    const existing = MOUNT_STATE_BY_CONTAINER.get(container) ?? null;
    if (
        existing !== null &&
        existing.policyList.parentNode === container &&
        existing.loadErrorsPanel.parentNode === container &&
        existing.panel.parentNode === container
    ) {
        preserveScrollPosition(container, () => {
            const capturedFocus = captureFocusedPluginControl(
                container,
                documentObject,
                existing
            );
            existing.currentPlugins = sortedPlugins;
            existing.currentRowOptions = rowOptions;
            existing.onReloadPlugins =
                typeof options.onReloadPlugins === "function" ? options.onReloadPlugins : null;
            existing.onSearchChange = options.onSearchChange ?? null;
            existing.policyState = policyState;
            if (existing.reloadButton) {
                existing.reloadButton.disabled = existing.onReloadPlugins === null;
            }
            if (existing.policySignature !== nextPolicySignature) {
                existing.policySignature = nextPolicySignature;
                renderPolicyRows(documentObject, existing.policyList, existing);
            }
            if (
                externalPluginErrors.length > 0 ||
                existing.loadErrorsCount > 0 ||
                !existing.loadErrorsPanel.hidden
            ) {
                existing.loadErrorsCount = externalPluginErrors.length;
                renderExternalPluginErrorsPanel(
                    documentObject,
                    existing.loadErrorsPanel,
                    externalPluginErrors
                );
            }
            if (documentObject.activeElement === existing.searchInput) {
                existing.currentQuery = String(existing.searchInput.value ?? "");
            } else {
                existing.currentQuery =
                    typeof options.searchQuery === "string" ? options.searchQuery : "";
                existing.searchControl.setValue(existing.currentQuery);
            }
            renderPluginRows(
                existing.rowList,
                existing.currentPlugins,
                existing.currentQuery,
                existing.currentRowOptions
            );
            restoreFocusedPluginControl(container, capturedFocus);
        });
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    const initialQuery = typeof options.searchQuery === "string" ? options.searchQuery : "";

    const policyList = createCard(documentObject, {
        className: "plugins-policy-list",
        padding: "none",
    });

    const loadErrorsPanel = createBanner(documentObject, {
        attrs: { "data-role": "external-plugin-load-errors" },
        className: "plugins-load-errors",
        tone: "danger",
    });
    renderExternalPluginErrorsPanel(documentObject, loadErrorsPanel, externalPluginErrors);

    const searchRow = documentObject.createElement("div");
    searchRow.className = "settings-search-row plugins-search-row";

    const rowList = documentObject.createElement("div");
    rowList.className = "plugins-row-list";

    const searchControl = createSearchInput(documentObject, {
        ariaLabel: "Search plugins",
        className: "settings-search-control plugins-search-control",
        onInput: (nextQuery) => {
            mountState.currentQuery = String(nextQuery ?? "");
            if (typeof mountState.onSearchChange === "function") {
                mountState.onSearchChange(mountState.currentQuery);
            }
            preserveScrollPosition(container, () => {
                renderPluginRows(
                    rowList,
                    mountState.currentPlugins,
                    mountState.currentQuery,
                    mountState.currentRowOptions
                );
            });
        },
        placeholder: "Search plugins...",
        size: "sm",
        value: initialQuery,
    });
    const searchInput = searchControl.input;
    searchInput.setAttribute("data-action", "search-plugins");
    searchInput.classList.add("settings-search-input", "plugins-search-input");
    searchRow.appendChild(searchControl.root);

    const reloadButton = createButton(documentObject, {
        ariaLabel: "Reload plugins",
        attrs: { "data-action": "reload-plugins" },
        className: "btn btn-xs",
        disabled: typeof options.onReloadPlugins !== "function",
        label: "Reload plugins",
        size: "xs",
    });
    searchRow.appendChild(reloadButton);

    const panel = createCard(documentObject, {
        children: [searchRow, rowList],
        className: "plugins-panel",
        padding: "none",
    });

    const mountState = {
        currentPlugins: sortedPlugins,
        currentQuery: initialQuery,
        currentRowOptions: rowOptions,
        loadErrorsCount: externalPluginErrors.length,
        loadErrorsPanel,
        onReloadPlugins:
            typeof options.onReloadPlugins === "function" ? options.onReloadPlugins : null,
        onSearchChange: options.onSearchChange ?? null,
        panel,
        policyList,
        policySignature: nextPolicySignature,
        policyState,
        reloadButton,
        rowList,
        searchControl,
        searchInput,
    };

    renderPolicyRows(documentObject, policyList, mountState);
    fragment.appendChild(policyList);
    fragment.appendChild(loadErrorsPanel);

    reloadButton.addEventListener("click", () => {
        if (!reloadButton.disabled && typeof mountState.onReloadPlugins === "function") {
            mountState.onReloadPlugins();
        }
    });

    renderPluginRows(rowList, mountState.currentPlugins, mountState.currentQuery, rowOptions);
    fragment.appendChild(panel);
    preserveScrollPosition(container, () => {
        container.replaceChildren(fragment);
    });
    MOUNT_STATE_BY_CONTAINER.set(container, mountState);
}

/**
 * Inserts an inline runtime error banner inside `card` right above its collapsible details pane.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} card Rendered plugin card element.
 * @param {string} errorMessage Runtime load or activation diagnostic message.
 */
function appendRuntimeErrorBanner(documentObject, card, errorMessage) {
    const banner = createBanner(documentObject, {
        attrs: {
            "data-no-expand": "true",
            "data-role": "plugin-runtime-error",
        },
        className: "error-banner plugin-runtime-error",
        message: `Runtime error: ${errorMessage}`,
        tone: "danger",
    });

    const detailsNode = card.querySelector?.(".plugin-row-details") ?? null;
    if (detailsNode && detailsNode.parentNode === card) {
        if (typeof card.insertBefore === "function") {
            card.insertBefore(banner, detailsNode);
        } else {
            const beforeDetails = [...card.childNodes].filter((node) => node !== detailsNode);
            card.replaceChildren(...beforeDetails, banner, detailsNode);
        }
    } else {
        card.appendChild(banner);
    }
}

/**
 * Builds a deterministic signature for policy rows so unchanged policy DOM stays mounted.
 * @param {{ allowExternalPlugins: boolean, externalPluginsPath: string | null, globalWasmEnabled: boolean }} policyState Current policy state.
 * @returns {string}
 */
function buildPolicySignature(policyState) {
    return `${policyState.allowExternalPlugins ? "1" : "0"}|${policyState.globalWasmEnabled ? "1" : "0"}|${policyState.externalPluginsPath ?? ""}`;
}

/**
 * Builds one top-level policy switch row above the unified plugin list.
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, checked: boolean, description: string, onToggle: () => void, pathFallbackText?: string, pathLabel?: string, pathRole?: string, pathValue?: string | null, scopeBucket?: "device" | "vault_local" | "vault_shared", title: string }} rowSpec Row specification.
 * @returns {HTMLElement}
 */
function buildPolicyToggleRow(documentObject, rowSpec) {
    const row = documentObject.createElement("div");
    row.className = "plugins-policy-row";

    const info = documentObject.createElement("div");
    info.className = "plugins-policy-info";

    const titleRow = documentObject.createElement("div");
    titleRow.className = "settings-label-row";

    const title = documentObject.createElement("div");
    title.className = "plugins-policy-title";
    title.textContent = rowSpec.title;
    titleRow.appendChild(title);

    if (rowSpec.scopeBucket) {
        titleRow.appendChild(
            createBadge(documentObject, {
                attrs: { "data-settings-scope-badge": rowSpec.scopeBucket },
                className: "settings-scope-badge",
                label:
                    rowSpec.scopeBucket === "vault_shared"
                        ? "Synced with vault"
                        : rowSpec.scopeBucket === "vault_local"
                          ? "This vault (local)"
                          : "This device",
                tone: rowSpec.scopeBucket === "vault_shared" ? "accent" : "neutral",
            })
        );
    }
    info.appendChild(titleRow);

    const description = documentObject.createElement("p");
    description.className = "muted-note plugins-policy-desc";
    description.textContent = rowSpec.description;
    info.appendChild(description);

    if (typeof rowSpec.pathRole === "string" && rowSpec.pathRole.length > 0) {
        const pathRow = documentObject.createElement("div");
        pathRow.className = "plugins-policy-path-row";
        if (typeof rowSpec.pathValue === "string" && rowSpec.pathValue.length > 0) {
            if (typeof rowSpec.pathLabel === "string" && rowSpec.pathLabel.length > 0) {
                const pathLabel = documentObject.createElement("span");
                pathLabel.className = "plugins-policy-path-label";
                pathLabel.textContent = rowSpec.pathLabel;
                pathRow.appendChild(pathLabel);
            }
            const pathCode = documentObject.createElement("code");
            pathCode.className = "plugins-policy-path";
            pathCode.setAttribute("data-role", rowSpec.pathRole);
            pathCode.textContent = rowSpec.pathValue;
            pathRow.appendChild(pathCode);
        } else if (typeof rowSpec.pathFallbackText === "string") {
            const emptyHint = documentObject.createElement("span");
            emptyHint.className = "muted-note plugins-policy-path-empty";
            emptyHint.setAttribute("data-role", rowSpec.pathRole);
            emptyHint.textContent = rowSpec.pathFallbackText;
            pathRow.appendChild(emptyHint);
        }
        info.appendChild(pathRow);
    }

    row.appendChild(info);
    row.appendChild(
        buildToggleSwitch(documentObject, {
            action: rowSpec.action,
            ariaLabel: rowSpec.title,
            checked: rowSpec.checked,
            disabled: false,
            onToggle: rowSpec.onToggle,
            title: rowSpec.title,
        })
    );
    return row;
}

/**
 * Captures an identity descriptor for the currently focused replaceable control inside `container`
 * so keyboard focus can be restored without scrolling after row or policy list replacement.
 * @param {HTMLElement} container Plugins overview container.
 * @param {Document} documentObject Owning document.
 * @param {{ reloadButton: HTMLElement | null, searchControl: { clearButton?: HTMLElement | null }, searchInput: HTMLElement | null }} mountState Mounted persistent controls.
 * @returns {{ action: string, permission: string | null, pluginId: string | null } | null}
 */
function captureFocusedPluginControl(container, documentObject, mountState) {
    const activeElement = /** @type {HTMLElement | null} */ (documentObject?.activeElement ?? null);
    if (!activeElement || typeof container.contains !== "function" || !container.contains(activeElement)) {
        return null;
    }
    if (
        activeElement === mountState.searchInput ||
        activeElement === mountState.searchControl?.clearButton ||
        activeElement === mountState.reloadButton
    ) {
        return null;
    }
    const action = activeElement.getAttribute?.("data-action") ?? "";
    if (action.length === 0) {
        return null;
    }
    const pluginId = resolveControlPluginId(activeElement);
    const permission = activeElement.getAttribute?.("data-permission") ?? null;
    return { action, permission, pluginId };
}

/**
 * Returns true when a plugin descriptor matches the case-insensitive search query.
 * @param {PluginDescriptor} plugin Plugin descriptor DTO.
 * @param {string} normalizedQuery Lowercased trimmed search needle.
 * @returns {boolean}
 */
function matchesPluginSearch(plugin, normalizedQuery) {
    if (normalizedQuery.length === 0) {
        return true;
    }
    const trustProfile = resolvePluginTrustProfile(plugin);
    const haystack = [
        plugin.name,
        plugin.id,
        plugin.description,
        plugin.origin,
        STATUS_LABELS.get(plugin.status) ?? plugin.status,
        WASM_MODE_LABELS.get(formatWasmMode(plugin)) ?? "",
        EXECUTION_MODEL_LABELS.get(trustProfile.executionModel) ?? trustProfile.executionModel,
        ISOLATION_LEVEL_LABELS.get(trustProfile.isolationLevel) ?? trustProfile.isolationLevel,
        CODE_AUDITABILITY_LABELS.get(trustProfile.codeAuditability) ??
            trustProfile.codeAuditability,
        ...collectHandlerExtensions(plugin.fileHandlers),
        ...(Array.isArray(plugin.requires) ? plugin.requires : []),
    ]
        .filter((part) => typeof part === "string" && part.length > 0)
        .join(" ")
        .toLowerCase();
    return haystack.includes(normalizedQuery);
}

/**
 * Renders non-superseded external plugin package load failures inside `panel`, hiding it when empty.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} panel Target alert container.
 * @param {Array<ExternalPluginLoadError>} loadErrors Normalized failed external packages.
 */
function renderExternalPluginErrorsPanel(documentObject, panel, loadErrors) {
    const contentHost = panel.querySelector?.(".skit-banner-content") ?? panel;
    if (!Array.isArray(loadErrors) || loadErrors.length === 0) {
        panel.hidden = true;
        contentHost.replaceChildren();
        return;
    }
    panel.hidden = false;
    const fragment = documentObject.createDocumentFragment();

    const title = documentObject.createElement("div");
    title.className = "plugins-load-errors-title";
    title.textContent =
        loadErrors.length === 1
            ? "1 external plugin package failed to load"
            : `${loadErrors.length} external plugin packages failed to load`;
    fragment.appendChild(title);

    const list = documentObject.createElement("ul");
    list.className = "plugins-load-errors-list";
    for (const entry of loadErrors) {
        const item = documentObject.createElement("li");
        item.className = "plugins-load-error-item";

        const header = documentObject.createElement("div");
        header.className = "plugins-load-error-header";

        const candidate = documentObject.createElement("code");
        candidate.className = "plugins-load-error-candidate";
        candidate.textContent = entry.candidateName;
        header.appendChild(candidate);

        if (entry.pluginId !== null) {
            const meta = documentObject.createElement("span");
            meta.className = "plugins-load-error-meta";
            meta.textContent =
                entry.version !== null ? `${entry.pluginId} ${entry.version}` : entry.pluginId;
            header.appendChild(meta);
        }
        item.appendChild(header);

        const reason = documentObject.createElement("div");
        reason.className = "plugins-load-error-reason";
        reason.textContent = entry.reason;
        item.appendChild(reason);

        list.appendChild(item);
    }
    fragment.appendChild(list);
    contentHost.replaceChildren(fragment);
}

/**
 * Renders the filtered unified plugin rows inside `rowList`.
 * @param {HTMLElement} rowList Target list container.
 * @param {Array<PluginDescriptor>} sortedPlugins Alphabetically sorted plugin descriptors.
 * @param {string} rawQuery Raw search input text.
 * @param {{ allowExternalPlugins: boolean, expandedPluginIds: Set<string>, onOpenPluginSettings: ((tabId: string) => void) | null, onSetHostPermissions: ((pluginId: string, permissions: Array<string>) => void) | null, onToggleExpanded: ((pluginId: string, expanded: boolean) => void) | null, onToggleExternalApproval: (pluginId: string, approved: boolean) => void, onTogglePluginEnabled: ((pluginId: string, enabled: boolean) => void) | null, pluginNamesById?: Map<string, string> | null, pluginSettingsTabIds: Map<string, string> | null, runtimeErrors: Map<string, string> }} rowOptions Shared card options and callbacks.
 */
function renderPluginRows(rowList, sortedPlugins, rawQuery, rowOptions) {
    const documentObject = rowList.ownerDocument;
    if (sortedPlugins.length === 0) {
        rowList.replaceChildren(
            createEmptyState(documentObject, {
                className: "skit-empty-state-compact plugins-empty-note",
                description: "No plugins loaded.",
                title: "",
            })
        );
        return;
    }

    const normalizedQuery = String(rawQuery ?? "").trim().toLowerCase();
    const visiblePlugins = sortedPlugins.filter((plugin) =>
        matchesPluginSearch(plugin, normalizedQuery)
    );
    if (visiblePlugins.length === 0) {
        rowList.replaceChildren(
            createEmptyState(documentObject, {
                className: "skit-empty-state-compact plugins-empty-note",
                description: "No matching plugins.",
                title: "",
            })
        );
        return;
    }

    const listFragment = documentObject.createDocumentFragment();
    for (const plugin of visiblePlugins) {
        const settingsTabId = rowOptions.pluginSettingsTabIds?.get(plugin.id) ?? null;
        const card = buildPluginRowCard(documentObject, plugin, {
            allowExternalPlugins: rowOptions.allowExternalPlugins,
            expandedPluginIds: rowOptions.expandedPluginIds,
            onOpenPluginSettings: rowOptions.onOpenPluginSettings,
            onSetHostPermissions: rowOptions.onSetHostPermissions,
            onToggleExpanded: rowOptions.onToggleExpanded,
            onToggleExternalApproval: rowOptions.onToggleExternalApproval,
            onTogglePluginEnabled: rowOptions.onTogglePluginEnabled,
            pluginNamesById: rowOptions.pluginNamesById,
            settingsTabId,
        });
        const runtimeError = rowOptions.runtimeErrors?.get(plugin.id) ?? null;
        if (runtimeError !== null) {
            appendRuntimeErrorBanner(documentObject, card, runtimeError);
        }
        listFragment.appendChild(card);
    }
    rowList.replaceChildren(listFragment);
}

/**
 * Renders the top global external-plugin and WASM policy rows inside `policyList`, reading live
 * toggle callbacks from `mountState.policyState` so surviving rows never invoke stale closures.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} policyList Target policy list element.
 * @param {{ policyState: { allowExternalPlugins: boolean, externalPluginsPath: string | null, globalWasmEnabled: boolean, onToggleAllowExternal: ((allowed: boolean) => void) | null, onToggleGlobalWasm: (enabled: boolean) => void } }} mountState Live mount state.
 */
function renderPolicyRows(documentObject, policyList, mountState) {
    const policyState = mountState.policyState;
    const fragment = documentObject.createDocumentFragment();
    fragment.appendChild(
        buildPolicyToggleRow(documentObject, {
            action: "toggle-allow-external",
            checked: policyState.allowExternalPlugins,
            description:
                "Load plugins installed inside the active vault. External JS UI plugins run inside a sandboxed iframe over permission-checked RPC (remaining risks: granted permissions and panel UI spoofing); WASM modules still require individual approval.",
            onToggle: () => {
                const live = mountState.policyState;
                if (typeof live.onToggleAllowExternal === "function") {
                    live.onToggleAllowExternal(!live.allowExternalPlugins);
                }
            },
            pathFallbackText: "Open a vault to view the .stratomicon/plugins folder.",
            pathLabel: "Folder:",
            pathRole: "external-plugins-path",
            pathValue: policyState.externalPluginsPath,
            scopeBucket: "device",
            title: "Allow external plugins",
        })
    );
    fragment.appendChild(
        buildPolicyToggleRow(documentObject, {
            action: "toggle-global-wasm",
            checked: policyState.globalWasmEnabled,
            description:
                "Run sandboxed WebAssembly modules in trusted plugins. Plugins requiring WASM disable automatically when off.",
            onToggle: () => {
                const live = mountState.policyState;
                live.onToggleGlobalWasm(!live.globalWasmEnabled);
            },
            scopeBucket: "device",
            title: "Allow WASM execution",
        })
    );
    policyList.replaceChildren(fragment);
}

/**
 * Resolves the paired counterpart action name when an in-place toggle changes a button's `data-action`.
 * @param {string} action Captured action name.
 * @returns {string | null}
 */
function resolveAlternatePluginAction(action) {
    if (action === "approve-wasm") {
        return "revoke-wasm";
    }
    if (action === "revoke-wasm") {
        return "approve-wasm";
    }
    if (action === "approve-host-permissions") {
        return "revoke-host-permissions";
    }
    if (action === "revoke-host-permissions") {
        return "approve-host-permissions";
    }
    return null;
}

/**
 * Resolves the owning `pluginId` for an interactive control inside a plugin card.
 * @param {HTMLElement} control Candidate interactive element.
 * @returns {string | null}
 */
function resolveControlPluginId(control) {
    const direct = control.getAttribute?.("data-plugin-id");
    if (typeof direct === "string" && direct.length > 0) {
        return direct;
    }
    const card = typeof control.closest === "function" ? control.closest(".plugin-row-card") : null;
    const fromCard = card?.getAttribute?.("data-plugin-id") ?? null;
    return typeof fromCard === "string" && fromCard.length > 0 ? fromCard : null;
}

/**
 * Restores keyboard focus to the replacement plugin control using `{ preventScroll: true }`,
 * falling back to the same plugin card's disclosure button when the original control disappeared.
 * @param {HTMLElement} container Plugins overview container.
 * @param {{ action: string, permission: string | null, pluginId: string | null } | null} capturedFocus Captured control identity.
 */
function restoreFocusedPluginControl(container, capturedFocus) {
    if (capturedFocus === null || typeof container.querySelectorAll !== "function") {
        return;
    }
    const alternateAction = resolveAlternatePluginAction(capturedFocus.action);
    /** @type {HTMLElement | null} */
    let exactMatch = null;
    /** @type {HTMLElement | null} */
    let alternateMatch = null;
    /** @type {HTMLElement | null} */
    let cardFallback = null;

    for (const candidate of container.querySelectorAll("[data-action]")) {
        const element = /** @type {HTMLElement & { disabled?: boolean }} */ (candidate);
        if (element.disabled || typeof element.focus !== "function") {
            continue;
        }
        const candidateAction = element.getAttribute("data-action") ?? "";
        const candidatePluginId = resolveControlPluginId(element);
        if (candidatePluginId !== capturedFocus.pluginId) {
            continue;
        }
        const candidatePermission = element.getAttribute("data-permission") ?? null;
        if (
            candidateAction === capturedFocus.action &&
            candidatePermission === capturedFocus.permission
        ) {
            exactMatch = element;
            break;
        }
        if (
            alternateMatch === null &&
            alternateAction !== null &&
            candidateAction === alternateAction &&
            candidatePermission === capturedFocus.permission
        ) {
            alternateMatch = element;
        }
        if (
            cardFallback === null &&
            capturedFocus.pluginId !== null &&
            candidateAction === "toggle-plugin-details"
        ) {
            cardFallback = element;
        }
    }

    const target = exactMatch ?? alternateMatch ?? cardFallback;
    if (target !== null) {
        target.focus({ preventScroll: true });
    }
}

/**
 * Sorts plugin descriptors alphabetically by display title (`name`), tie-breaking by `id`.
 * @param {Array<PluginDescriptor>} plugins Plugin descriptors.
 * @returns {Array<PluginDescriptor>}
 */
function sortPluginsAlphabetically(plugins) {
    return [...plugins].sort((left, right) => {
        const leftTitle = String(left.name || left.id || "").trim();
        const rightTitle = String(right.name || right.id || "").trim();
        const titleOrder = leftTitle.localeCompare(rightTitle, undefined, {
            sensitivity: "base",
        });
        if (titleOrder !== 0) {
            return titleOrder;
        }
        return String(left.id || "").localeCompare(String(right.id || ""));
    });
}
