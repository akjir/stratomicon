// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Interactive visual Kando-style radial pie menu configurator mounted inside
 * `Settings -> Context menu`. Supports profile switching, live SVG wedge preview, nested submenu
 * drill-down (up to depth 4), searchable Action Registry binding, pinned angles, live preview,
 * atomic persistence to `global:context-menus`, and reset to default.
 */

import { createShellIcon } from "../shared/icons.js";
import { buildWedgeArcPath, computeRadialRingLayout } from "../shared/radial_layout.js";
import {
    CURATED_RADIAL_ICON_NAMES,
    DEFAULT_CUSTOM_PROFILE_ID,
    MAX_CUSTOM_MENU_DEPTH,
    MAX_CUSTOM_MENU_RING_ITEMS,
    RADIAL_ANGLE_PRESETS,
    SUPPORTED_CONTEXT_MENU_PROFILES,
    buildDefaultCustomRadialConfig,
    cloneContextMenusConfig,
    collectProfileNodeIds,
    generateRadialNodeId,
    resolveCustomRadialProfile,
} from "../shared/radial_menu_config.js";

const PREVIEW_CENTER_PX = 160;
const PREVIEW_DEADZONE_PX = 34;
const PREVIEW_RADIUS_PX = 104;
const PREVIEW_VIEWBOX_PX = 320;
const SAFE_TESTID_PATTERN = /^[a-z0-9-]+$/;
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Creates the Settings radial context menu visual editor controller.
 * @param {{
 *   container: HTMLElement | null,
 *   documentObject: Document,
 *   getAvailableActions?: () => ReadonlyArray<Readonly<ShellActionSnapshot>>,
 *   getCustomMenus?: () => ContextMenusConfig | null,
 *   onConfirmAction?: ((spec: ShellDialogSpec) => Promise<boolean>) | null,
 *   onNotify: (message: string, tone?: string) => void,
 *   onPreviewMenu?: ((items: Array<ContextMenuItem>) => void) | null,
 *   onResetContextMenus?: (() => Promise<ContextMenusSnapshot | null>) | null,
 *   onSaveContextMenus?: ((config: ContextMenusConfig) => Promise<ContextMenusSnapshot | null>) | null,
 * }} options Editor dependencies.
 * @returns {{ discardChanges: () => void, dispose: () => void, refresh: () => void, setCustomMenus: (config: ContextMenusConfig | null) => void }}
 */
export function createRadialMenuEditorController(options) {
    const {
        container,
        documentObject,
        getAvailableActions = () => [],
        getCustomMenus = () => null,
        onConfirmAction = null,
        onNotify,
        onPreviewMenu = null,
        onResetContextMenus = null,
        onSaveContextMenus = null,
    } = options;

    if (!container) {
        return { discardChanges() {}, dispose() {}, refresh() {}, setCustomMenus() {} };
    }

    const initialConfig = cloneContextMenusConfig(getCustomMenus());
    const state = {
        actionFilter: "",
        activeProfileId: DEFAULT_CUSTOM_PROFILE_ID,
        dirty: false,
        disposed: false,
        /** @type {ContextMenusConfig} */
        draft: cloneContextMenusConfig(initialConfig),
        /** @type {Array<string>} */
        pathIds: [],
        saving: false,
        /** @type {string | null} */
        selectedNodeId: null,
        statusMessage: "",
        statusTone: "muted",
        /** @type {ContextMenusConfig} */
        syncedConfig: initialConfig,
    };

    const getAvailableActionsList = () => {
        const list = getAvailableActions();
        const combined = Array.isArray(list) ? [...list] : [];
        if (!combined.some((entry) => entry.id === "shell:open-command-palette")) {
            combined.push({
                category: "Shell",
                contexts: ["global"],
                danger: false,
                icon: "search",
                id: "shell:open-command-palette",
                isBuiltIn: true,
                pluginId: null,
                shortLabel: "Commands",
                shortcut: "Alt+Shift+P",
                title: "Command palette",
            });
        }
        return combined;
    };

    const ensureProfile = (profileId) => {
        if (!Object.hasOwn(state.draft.profiles, profileId)) {
            state.draft.profiles[profileId] = { items: [] };
        }
        return state.draft.profiles[profileId];
    };

    const resolveActiveRingContext = () => {
        const profile = ensureProfile(state.activeProfileId);
        /** @type {Array<{ id: string | null, label: string }>} */
        const breadcrumbs = [{ id: null, label: "Root" }];
        let items = profile.items;
        let depth = 1;
        /** @type {Array<string>} */
        const validPath = [];

        for (const nodeId of state.pathIds) {
            const match = items.find(
                (entry) => entry.id === nodeId && entry.kind === "submenu"
            );
            if (!match || depth >= MAX_CUSTOM_MENU_DEPTH) {
                break;
            }
            if (!Array.isArray(match.children)) {
                match.children = [];
            }
            breadcrumbs.push({ id: match.id, label: match.label || "Submenu" });
            validPath.push(match.id);
            items = match.children;
            depth += 1;
        }
        state.pathIds = validPath;
        if (
            state.selectedNodeId !== null &&
            !items.some((entry) => entry.id === state.selectedNodeId)
        ) {
            state.selectedNodeId = items[0]?.id ?? null;
        } else if (state.selectedNodeId === null && items.length > 0) {
            state.selectedNodeId = items[0].id;
        }
        return { breadcrumbs, depth, items, profile };
    };

    const markDirty = (statusText = "") => {
        state.dirty = true;
        if (statusText.length > 0) {
            state.statusMessage = statusText;
            state.statusTone = "muted";
        }
    };

    const buildSavePayload = () => {
        const cloned = cloneContextMenusConfig(state.draft);
        // Prune completely empty non-custom profiles so saved config remains concise.
        for (const [profileKey, profile] of Object.entries(cloned.profiles)) {
            if (profileKey !== DEFAULT_CUSTOM_PROFILE_ID && profile.items.length === 0) {
                delete cloned.profiles[profileKey];
            }
        }
        return cloned;
    };

    const handleDiscard = (statusText = "") => {
        if (state.disposed || !state.dirty) {
            return;
        }
        state.draft = cloneContextMenusConfig(state.syncedConfig);
        state.dirty = false;
        state.pathIds = [];
        state.selectedNodeId = null;
        state.statusMessage = statusText;
        state.statusTone = "muted";
        render();
    };

    const handleSave = async () => {
        if (state.disposed || state.saving || typeof onSaveContextMenus !== "function") {
            return;
        }
        state.saving = true;
        state.statusMessage = "Saving custom radial menus...";
        state.statusTone = "muted";
        render();
        const payload = buildSavePayload();
        try {
            const snapshot = await onSaveContextMenus(payload);
            if (state.disposed) {
                return;
            }
            const persisted = snapshot?.config
                ? cloneContextMenusConfig(snapshot.config)
                : cloneContextMenusConfig(payload);
            state.syncedConfig = cloneContextMenusConfig(persisted);
            state.draft = persisted;
            state.dirty = false;
            state.statusMessage = "Saved custom radial menus.";
            state.statusTone = "success";
            onNotify("Saved custom radial context menus.", "success");
        } catch (error) {
            if (state.disposed) {
                return;
            }
            const message =
                error instanceof Error && error.message.length > 0
                    ? error.message
                    : "Failed to save custom radial menus.";
            state.statusMessage = message;
            state.statusTone = "error";
            onNotify(message, "error");
        } finally {
            state.saving = false;
            if (!state.disposed) {
                render();
            }
        }
    };

    const handleReset = async () => {
        if (state.disposed || state.saving || typeof onResetContextMenus !== "function") {
            return;
        }
        if (typeof onConfirmAction === "function") {
            const confirmed = await onConfirmAction({
                body: "Reset all custom radial context menu profiles back to the built-in default layout?",
                confirmDanger: true,
                confirmLabel: "Reset",
                title: "Reset radial menus",
            });
            if (!confirmed || state.disposed) {
                return;
            }
        }
        state.saving = true;
        render();
        try {
            await onResetContextMenus();
            if (state.disposed) {
                return;
            }
            const defaults = buildDefaultCustomRadialConfig();
            state.syncedConfig = cloneContextMenusConfig(defaults);
            state.draft = defaults;
            state.activeProfileId = DEFAULT_CUSTOM_PROFILE_ID;
            state.pathIds = [];
            state.selectedNodeId = state.draft.profiles.custom.items[0]?.id ?? null;
            state.dirty = false;
            state.statusMessage = "Restored built-in radial menu defaults.";
            state.statusTone = "success";
            onNotify("Restored default radial context menus.", "success");
        } catch (error) {
            if (state.disposed) {
                return;
            }
            const message =
                error instanceof Error && error.message.length > 0
                    ? error.message
                    : "Failed to reset custom radial menus.";
            state.statusMessage = message;
            state.statusTone = "error";
            onNotify(message, "error");
        } finally {
            state.saving = false;
            if (!state.disposed) {
                render();
            }
        }
    };

    const handlePreview = () => {
        if (typeof onPreviewMenu !== "function") {
            return;
        }
        const actions = getAvailableActionsList();
        const actionsById = new Map(actions.map((entry) => [entry.id, entry]));
        const profile = ensureProfile(state.activeProfileId);
        const previewItems = resolveCustomRadialProfile(profile, {
            actionsById,
            allowNonGlobalFallback: true,
            executeAction: (actionId) => {
                onNotify(`Preview triggered "${actionId}".`, "info");
            },
            onOpenCommandPalette: () => {
                onNotify("Preview triggered command palette.", "info");
            },
            targetItems: [
                {
                    actionId: "preview:ctx-open",
                    icon: "file",
                    label: "Sample context action",
                    onSelect: () => onNotify("Preview triggered sample context action.", "info"),
                    shortLabel: "Sample",
                },
            ],
        });
        if (previewItems.length === 0) {
            onNotify("Add at least one available action before previewing.", "warn");
            return;
        }
        onPreviewMenu(previewItems);
    };

    const addNodeToActiveRing = (kind) => {
        const { depth, items, profile } = resolveActiveRingContext();
        if (items.length >= MAX_CUSTOM_MENU_RING_ITEMS) {
            onNotify("Each radial ring supports up to 8 slices.", "warn");
            return;
        }
        if (kind === "submenu" && depth >= MAX_CUSTOM_MENU_DEPTH) {
            onNotify("Maximum radial submenu depth (4) reached.", "warn");
            return;
        }
        const usedIds = collectProfileNodeIds(profile.items);
        const actions = getAvailableActionsList();
        const defaultAction = actions[0] ?? null;

        /** @type {ContextMenuNode} */
        let nextNode;
        if (kind === "submenu") {
            nextNode = {
                children: [],
                icon: "folder",
                id: generateRadialNodeId(usedIds, "sub"),
                kind: "submenu",
                label: "New submenu",
                shortLabel: "Submenu",
            };
        } else if (kind === "context_slot") {
            nextNode = {
                icon: "edit",
                id: generateRadialNodeId(usedIds, "ctx"),
                kind: "context_slot",
                label: "Context",
                shortLabel: "Context",
            };
        } else {
            nextNode = {
                actionId: defaultAction?.id ?? "shell:open-settings",
                icon: defaultAction?.icon || "settings",
                id: generateRadialNodeId(usedIds, "act"),
                kind: "action",
                label: defaultAction?.title ?? "Open settings",
                shortLabel: defaultAction?.shortLabel || defaultAction?.title || "Action",
            };
        }
        items.push(nextNode);
        state.selectedNodeId = nextNode.id;
        markDirty();
        render();
    };

    const render = () => {
        if (state.disposed) {
            return;
        }
        const capturedFocus = captureFocusedEditorControl(container, documentObject);
        const actions = getAvailableActionsList();
        const actionsById = new Map(actions.map((entry) => [entry.id, entry]));
        const { breadcrumbs, depth, items } = resolveActiveRingContext();
        const selectedNode =
            items.find((entry) => entry.id === state.selectedNodeId) ?? null;

        const fragment = documentObject.createDocumentFragment();
        const root = documentObject.createElement("div");
        root.className = "radial-editor";

        // 1. Top toolbar: profile selector + Preview / Discard / Save / Reset actions.
        const toolbar = documentObject.createElement("div");
        toolbar.className = "radial-editor-toolbar";

        const profileSelect = documentObject.createElement("select");
        profileSelect.className = "select-input radial-editor-profile-select";
        profileSelect.setAttribute("aria-label", "Radial menu profile");
        profileSelect.dataset.testid = "radial-editor-profile-select";
        for (const entry of SUPPORTED_CONTEXT_MENU_PROFILES) {
            const opt = documentObject.createElement("option");
            opt.value = entry.id;
            const hasItems = (state.draft.profiles[entry.id]?.items?.length ?? 0) > 0;
            opt.textContent = hasItems ? `${entry.label} *` : entry.label;
            profileSelect.appendChild(opt);
        }
        profileSelect.value = state.activeProfileId;
        profileSelect.addEventListener("change", () => {
            state.activeProfileId = profileSelect.value || DEFAULT_CUSTOM_PROFILE_ID;
            state.pathIds = [];
            state.selectedNodeId = null;
            render();
        });

        const toolbarActions = documentObject.createElement("div");
        toolbarActions.className = "radial-editor-toolbar-actions";

        const previewBtn = createActionButton(documentObject, "Preview live menu", "btn btn-xs", () =>
            handlePreview()
        );
        previewBtn.dataset.testid = "radial-editor-preview-btn";

        const discardBtn = createActionButton(
            documentObject,
            "Discard changes",
            "btn btn-xs",
            () => {
                if (!state.saving) {
                    handleDiscard("Discarded unsaved radial menu changes.");
                }
            }
        );
        discardBtn.dataset.testid = "radial-editor-discard-btn";
        discardBtn.disabled = !state.dirty || state.saving;

        const saveBtn = createActionButton(
            documentObject,
            state.saving ? "Saving..." : state.dirty ? "Save changes" : "Save",
            "btn btn-primary btn-xs",
            () => {
                void handleSave();
            }
        );
        saveBtn.dataset.testid = "radial-editor-save-btn";
        saveBtn.disabled = state.saving;

        const resetBtn = createActionButton(
            documentObject,
            "Reset to default",
            "btn btn-xs",
            () => {
                void handleReset();
            }
        );
        resetBtn.dataset.testid = "radial-editor-reset-btn";
        resetBtn.disabled = state.saving;

        toolbarActions.append(previewBtn, discardBtn, saveBtn, resetBtn);
        toolbar.append(profileSelect, toolbarActions);
        root.appendChild(toolbar);

        // 2. Two-column workspace: Left interactive SVG ring preview + Right slice inspector.
        const workspace = documentObject.createElement("div");
        workspace.className = "radial-editor-workspace";

        const stageCol = documentObject.createElement("div");
        stageCol.className = "radial-editor-stage-col";

        // Breadcrumb bar.
        const crumbBar = documentObject.createElement("div");
        crumbBar.className = "radial-editor-breadcrumbs";
        breadcrumbs.forEach((crumb, crumbIndex) => {
            if (crumbIndex > 0) {
                const sep = documentObject.createElement("span");
                sep.className = "radial-editor-crumb-sep";
                sep.textContent = "/";
                crumbBar.appendChild(sep);
            }
            const crumbBtn = documentObject.createElement("button");
            crumbBtn.type = "button";
            crumbBtn.className =
                crumbIndex === breadcrumbs.length - 1
                    ? "radial-editor-crumb is-current"
                    : "radial-editor-crumb";
            crumbBtn.textContent = crumb.label;
            crumbBtn.addEventListener("click", () => {
                state.pathIds = state.pathIds.slice(0, crumbIndex);
                state.selectedNodeId = null;
                render();
            });
            crumbBar.appendChild(crumbBtn);
        });
        const countBadge = documentObject.createElement("span");
        countBadge.className = "radial-editor-count-badge";
        countBadge.textContent = `${items.length} / ${MAX_CUSTOM_MENU_RING_ITEMS} slices`;
        crumbBar.appendChild(countBadge);
        stageCol.appendChild(crumbBar);

        // Visual SVG radial ring preview.
        stageCol.appendChild(
            buildRadialPreviewCanvas(documentObject, items, actionsById, state, {
                onBack: () => {
                    state.pathIds.pop();
                    state.selectedNodeId = null;
                    render();
                },
                onEnterSubmenu: (nodeId) => {
                    if (depth < MAX_CUSTOM_MENU_DEPTH) {
                        state.pathIds.push(nodeId);
                        state.selectedNodeId = null;
                        render();
                    }
                },
                onSelectNode: (nodeId) => {
                    state.selectedNodeId = nodeId;
                    render();
                },
            })
        );

        // Add-slice controls.
        const addBar = documentObject.createElement("div");
        addBar.className = "radial-editor-add-bar";
        const atRingLimit = items.length >= MAX_CUSTOM_MENU_RING_ITEMS;

        const addActionBtn = createActionButton(documentObject, "Add action", "btn btn-xs", () =>
            addNodeToActiveRing("action")
        );
        addActionBtn.dataset.testid = "radial-editor-add-action";
        addActionBtn.disabled = atRingLimit;

        const addSubmenuBtn = createActionButton(
            documentObject,
            "Add submenu",
            "btn btn-xs",
            () => addNodeToActiveRing("submenu")
        );
        addSubmenuBtn.dataset.testid = "radial-editor-add-submenu";
        addSubmenuBtn.disabled = atRingLimit || depth >= MAX_CUSTOM_MENU_DEPTH;

        const addContextBtn = createActionButton(
            documentObject,
            "Add context slot",
            "btn btn-xs",
            () => addNodeToActiveRing("context_slot")
        );
        addContextBtn.dataset.testid = "radial-editor-add-context";
        addContextBtn.disabled = atRingLimit;

        addBar.append(addActionBtn, addSubmenuBtn, addContextBtn);
        stageCol.appendChild(addBar);

        // Right column: Slice Inspector.
        const inspectorCol = buildSliceInspector(
            documentObject,
            selectedNode,
            items,
            depth,
            actions,
            actionsById,
            state,
            {
                onEnterSubmenu: (nodeId) => {
                    if (depth < MAX_CUSTOM_MENU_DEPTH) {
                        state.pathIds.push(nodeId);
                        state.selectedNodeId = null;
                        render();
                    }
                },
                onMutate: () => {
                    markDirty();
                    render();
                },
                onRemoveSelected: () => {
                    const idx = items.findIndex((entry) => entry.id === state.selectedNodeId);
                    if (idx >= 0) {
                        items.splice(idx, 1);
                        state.selectedNodeId = items[Math.min(idx, items.length - 1)]?.id ?? null;
                        markDirty();
                        render();
                    }
                },
                onReorderSelected: (delta) => {
                    const idx = items.findIndex((entry) => entry.id === state.selectedNodeId);
                    const nextIdx = idx + delta;
                    if (idx >= 0 && nextIdx >= 0 && nextIdx < items.length) {
                        const [moved] = items.splice(idx, 1);
                        items.splice(nextIdx, 0, moved);
                        markDirty();
                        render();
                    }
                },
            }
        );

        workspace.append(stageCol, inspectorCol);
        root.appendChild(workspace);

        if (state.statusMessage.length > 0) {
            const statusLine = documentObject.createElement("p");
            statusLine.className = `radial-editor-status is-${state.statusTone}`;
            statusLine.textContent = state.statusMessage;
            root.appendChild(statusLine);
        }

        fragment.appendChild(root);
        container.replaceChildren(fragment);
        restoreFocusedEditorControl(container, capturedFocus);
    };

    render();

    return {
        discardChanges() {
            handleDiscard("");
        },
        dispose() {
            state.disposed = true;
            container.replaceChildren();
        },
        refresh() {
            if (!state.disposed) {
                render();
            }
        },
        setCustomMenus(nextConfig) {
            if (state.disposed) {
                return;
            }
            const cloned = cloneContextMenusConfig(nextConfig);
            state.syncedConfig = cloneContextMenusConfig(cloned);
            if (!state.dirty) {
                state.draft = cloned;
                state.pathIds = [];
                state.selectedNodeId = null;
                render();
            }
        },
    };
}

function buildRadialPreviewCanvas(documentObject, items, actionsById, state, callbacks) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "radial-editor-canvas";

    const svg = createSvgNode(documentObject, "svg", "radial-editor-svg");
    svg.setAttribute("viewBox", `0 0 ${PREVIEW_VIEWBOX_PX} ${PREVIEW_VIEWBOX_PX}`);
    svg.setAttribute("aria-hidden", "true");

    const halo = createSvgNode(documentObject, "circle", "radial-menu-ring-halo");
    halo.setAttribute("cx", String(PREVIEW_CENTER_PX));
    halo.setAttribute("cy", String(PREVIEW_CENTER_PX));
    halo.setAttribute("r", String(PREVIEW_RADIUS_PX));
    svg.appendChild(halo);

    const previewItems = items.map((node) => {
        const action = node.actionId ? actionsById.get(node.actionId) ?? null : null;
        const label =
            node.label ||
            (node.kind === "context_slot"
                ? "Context"
                : node.kind === "submenu"
                  ? "Submenu"
                  : action?.title || node.actionId || "Action");
        return {
            actionId: node.id,
            angle: typeof node.angle === "number" ? node.angle : null,
            checked: false,
            children: node.kind === "submenu" ? [] : null,
            danger: Boolean(action?.danger),
            disabled: false,
            icon: node.icon || action?.icon || null,
            label,
            onSelect: null,
            shortLabel: node.shortLabel || action?.shortLabel || label,
            shortcut: "",
        };
    });

    const layout = computeRadialRingLayout(previewItems, {
        backAngleDeg: state.pathIds.length > 0 ? 180 : null,
        centerX: PREVIEW_CENTER_PX,
        centerY: PREVIEW_CENTER_PX,
        radiusPx: PREVIEW_RADIUS_PX,
        viewportHeight: PREVIEW_VIEWBOX_PX,
        viewportWidth: PREVIEW_VIEWBOX_PX,
    });

    const nodesOverlay = documentObject.createElement("div");
    nodesOverlay.className = "radial-editor-nodes";

    // Center hub button (Back when nested, profile label at root).
    const centerBtn = documentObject.createElement("button");
    centerBtn.type = "button";
    centerBtn.className = "radial-editor-center";
    centerBtn.style.left = formatCanvasPercent(PREVIEW_CENTER_PX);
    centerBtn.style.top = formatCanvasPercent(PREVIEW_CENTER_PX);
    if (state.pathIds.length > 0) {
        centerBtn.setAttribute("aria-label", "Back to parent ring");
        centerBtn.appendChild(createShellIcon(documentObject, "arrow-left", "ui-icon-xs"));
        centerBtn.addEventListener("click", callbacks.onBack);
    } else {
        centerBtn.disabled = true;
        centerBtn.textContent = items.length === 0 ? "Empty" : "Root";
    }
    nodesOverlay.appendChild(centerBtn);

    for (const slot of layout.slots) {
        const sourceNode = items[slot.index];
        const isSelected = sourceNode.id === state.selectedNodeId;
        if (isSelected) {
            const wedge = createSvgNode(documentObject, "path", "radial-menu-wedge");
            wedge.setAttribute(
                "d",
                buildWedgeArcPath(
                    PREVIEW_CENTER_PX,
                    PREVIEW_CENTER_PX,
                    PREVIEW_DEADZONE_PX,
                    PREVIEW_RADIUS_PX + 20,
                    slot.sectorStartDeg,
                    slot.sectorEndDeg
                )
            );
            svg.appendChild(wedge);
        }

        const pill = documentObject.createElement("button");
        pill.type = "button";
        pill.className = isSelected
            ? "radial-editor-slice is-selected"
            : "radial-editor-slice";
        pill.dataset.nodeId = sourceNode.id;
        pill.style.left = formatCanvasPercent(slot.x);
        pill.style.top = formatCanvasPercent(slot.y);
        if (slot.item.icon) {
            pill.appendChild(createShellIcon(documentObject, slot.item.icon, "ui-icon-xs"));
        }
        const textSpan = documentObject.createElement("span");
        textSpan.className = "radial-editor-slice-label";
        textSpan.textContent = slot.item.shortLabel;
        pill.appendChild(textSpan);
        if (sourceNode.kind === "submenu") {
            pill.appendChild(createShellIcon(documentObject, "chevron-right", "ui-icon-xs"));
            pill.addEventListener("dblclick", () => callbacks.onEnterSubmenu(sourceNode.id));
        }
        pill.addEventListener("click", () => callbacks.onSelectNode(sourceNode.id));
        nodesOverlay.appendChild(pill);
    }

    wrapper.append(svg, nodesOverlay);
    return wrapper;
}

function buildSliceInspector(
    documentObject,
    selectedNode,
    items,
    depth,
    actions,
    actionsById,
    state,
    callbacks
) {
    const panel = documentObject.createElement("div");
    panel.className = "radial-editor-inspector";

    if (selectedNode === null) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note";
        empty.textContent = "Select a slice on the radial preview or add a new slice to customize this ring.";
        panel.appendChild(empty);
        return panel;
    }

    const header = documentObject.createElement("div");
    header.className = "radial-editor-inspector-header";
    const kindBadge = documentObject.createElement("span");
    kindBadge.className = "radial-editor-kind-badge";
    kindBadge.textContent =
        selectedNode.kind === "submenu"
            ? "Submenu"
            : selectedNode.kind === "context_slot"
              ? "Context actions"
              : "Action";
    header.appendChild(kindBadge);

    if (selectedNode.kind === "submenu" && depth < MAX_CUSTOM_MENU_DEPTH) {
        const openSubBtn = createActionButton(
            documentObject,
            `Edit items (${selectedNode.children?.length ?? 0})`,
            "btn btn-xs",
            () => callbacks.onEnterSubmenu(selectedNode.id)
        );
        openSubBtn.dataset.testid = "radial-editor-open-submenu";
        header.appendChild(openSubBtn);
    }
    panel.appendChild(header);

    // Action binding picker (with live search filter).
    if (selectedNode.kind === "action") {
        const filterField = createLabeledControl(documentObject, "Filter actions");
        const filterInput = documentObject.createElement("input");
        filterInput.type = "search";
        filterInput.className = "text-input";
        filterInput.placeholder = "Search commands or plugins...";
        filterInput.dataset.testid = "radial-editor-action-filter";
        filterInput.value = state.actionFilter;
        filterInput.addEventListener("input", () => {
            state.actionFilter = filterInput.value;
            populateActionSelect(actionSelect, actions, selectedNode.actionId ?? "", state.actionFilter);
        });
        filterField.appendChild(filterInput);
        panel.appendChild(filterField);

        const actionField = createLabeledControl(documentObject, "Bound action");
        const actionSelect = documentObject.createElement("select");
        actionSelect.className = "select-input";
        actionSelect.dataset.testid = "radial-editor-action-select";
        populateActionSelect(actionSelect, actions, selectedNode.actionId ?? "", state.actionFilter);
        actionSelect.addEventListener("change", () => {
            selectedNode.actionId = actionSelect.value;
            const resolved = actionsById.get(actionSelect.value) ?? null;
            if (resolved !== null) {
                selectedNode.label = resolved.title;
                selectedNode.shortLabel = resolved.shortLabel || resolved.title.slice(0, 18);
                if (resolved.icon) {
                    selectedNode.icon = resolved.icon;
                }
            }
            callbacks.onMutate();
        });
        actionField.appendChild(actionSelect);
        panel.appendChild(actionField);
    }

    // Label input.
    const labelField = createLabeledControl(documentObject, "Label");
    const labelInput = documentObject.createElement("input");
    labelInput.type = "text";
    labelInput.className = "text-input";
    labelInput.maxLength = 64;
    labelInput.dataset.testid = "radial-editor-label-input";
    labelInput.value = selectedNode.label ?? "";
    labelInput.addEventListener("change", () => {
        const trimmed = labelInput.value.trim();
        if (trimmed.length > 0) {
            selectedNode.label = trimmed;
        } else if (selectedNode.kind !== "submenu") {
            delete selectedNode.label;
        }
        callbacks.onMutate();
    });
    labelField.appendChild(labelInput);
    panel.appendChild(labelField);

    // Short label input.
    const shortField = createLabeledControl(documentObject, "Short label");
    const shortInput = documentObject.createElement("input");
    shortInput.type = "text";
    shortInput.className = "text-input";
    shortInput.maxLength = 32;
    shortInput.dataset.testid = "radial-editor-short-label-input";
    shortInput.value = selectedNode.shortLabel ?? "";
    shortInput.addEventListener("change", () => {
        const trimmed = shortInput.value.trim();
        if (trimmed.length > 0) {
            selectedNode.shortLabel = trimmed;
        } else {
            delete selectedNode.shortLabel;
        }
        callbacks.onMutate();
    });
    shortField.appendChild(shortInput);
    panel.appendChild(shortField);

    // Icon selector.
    const iconField = createLabeledControl(documentObject, "Icon");
    const iconSelect = documentObject.createElement("select");
    iconSelect.className = "select-input";
    iconSelect.dataset.testid = "radial-editor-icon-select";
    const noneIconOpt = documentObject.createElement("option");
    noneIconOpt.value = "";
    noneIconOpt.textContent = "Default / none";
    iconSelect.appendChild(noneIconOpt);
    const iconNames = new Set(CURATED_RADIAL_ICON_NAMES);
    if (selectedNode.icon) {
        iconNames.add(selectedNode.icon);
    }
    for (const iconName of [...iconNames].sort()) {
        const opt = documentObject.createElement("option");
        opt.value = iconName;
        opt.textContent = iconName;
        iconSelect.appendChild(opt);
    }
    iconSelect.value = selectedNode.icon ?? "";
    iconSelect.addEventListener("change", () => {
        if (iconSelect.value.length > 0) {
            selectedNode.icon = iconSelect.value;
        } else {
            delete selectedNode.icon;
        }
        callbacks.onMutate();
    });
    iconField.appendChild(iconSelect);
    panel.appendChild(iconField);

    // Pinned angle selector.
    const angleField = createLabeledControl(documentObject, "Angle");
    const angleSelect = documentObject.createElement("select");
    angleSelect.className = "select-input";
    angleSelect.dataset.testid = "radial-editor-angle-select";
    for (const preset of RADIAL_ANGLE_PRESETS) {
        const opt = documentObject.createElement("option");
        opt.value = preset.angle === null ? "" : String(preset.angle);
        opt.textContent = preset.label;
        angleSelect.appendChild(opt);
    }
    if (
        typeof selectedNode.angle === "number" &&
        !RADIAL_ANGLE_PRESETS.some((preset) => preset.angle === selectedNode.angle)
    ) {
        const customOpt = documentObject.createElement("option");
        customOpt.value = String(selectedNode.angle);
        customOpt.textContent = `Custom (${selectedNode.angle}°)`;
        angleSelect.appendChild(customOpt);
    }
    angleSelect.value = typeof selectedNode.angle === "number" ? String(selectedNode.angle) : "";
    angleSelect.addEventListener("change", () => {
        if (angleSelect.value === "") {
            delete selectedNode.angle;
        } else {
            const parsed = Number.parseInt(angleSelect.value, 10);
            if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 359) {
                selectedNode.angle = parsed;
            }
        }
        callbacks.onMutate();
    });
    angleField.appendChild(angleSelect);
    panel.appendChild(angleField);

    // Order and removal controls.
    const footer = documentObject.createElement("div");
    footer.className = "radial-editor-inspector-footer";
    const selectedIndex = items.findIndex((entry) => entry.id === selectedNode.id);

    const earlierBtn = createActionButton(documentObject, "Move earlier", "btn btn-xs", () =>
        callbacks.onReorderSelected(-1)
    );
    earlierBtn.dataset.testid = "radial-editor-move-earlier-btn";
    earlierBtn.disabled = selectedIndex <= 0;

    const laterBtn = createActionButton(documentObject, "Move later", "btn btn-xs", () =>
        callbacks.onReorderSelected(1)
    );
    laterBtn.dataset.testid = "radial-editor-move-later-btn";
    laterBtn.disabled = selectedIndex < 0 || selectedIndex >= items.length - 1;

    const removeBtn = createActionButton(documentObject, "Remove slice", "btn btn-danger btn-xs", () =>
        callbacks.onRemoveSelected()
    );
    removeBtn.dataset.testid = "radial-editor-remove-btn";

    footer.append(earlierBtn, laterBtn, removeBtn);
    panel.appendChild(footer);

    return panel;
}

/**
 * Captures the currently focused radial editor control and optional input selection range prior to
 * DOM replacement so edits never drop keyboard focus to `document.body`.
 * @param {HTMLElement} container Radial editor mount container.
 * @param {Document} documentObject Owning DOM document.
 * @returns {{ nodeId: string | null, selectionEnd: number | null, selectionStart: number | null, testId: string | null } | null}
 */
function captureFocusedEditorControl(container, documentObject) {
    const activeElement = /** @type {any} */ (documentObject?.activeElement ?? null);
    if (!activeElement || activeElement.nodeType !== 1 || !container.contains(activeElement)) {
        return null;
    }
    const rawTestId =
        typeof activeElement.dataset?.testid === "string"
            ? activeElement.dataset.testid
            : activeElement.getAttribute?.("data-testid") ?? null;
    const testId =
        typeof rawTestId === "string" && SAFE_TESTID_PATTERN.test(rawTestId) ? rawTestId : null;
    const rawNodeId =
        typeof activeElement.dataset?.nodeId === "string"
            ? activeElement.dataset.nodeId
            : activeElement.getAttribute?.("data-node-id") ?? null;
    const nodeId = typeof rawNodeId === "string" && rawNodeId.length > 0 ? rawNodeId : null;
    if (testId === null && nodeId === null) {
        return null;
    }
    const isTextInput =
        activeElement.tagName === "INPUT" &&
        (activeElement.type === "text" || activeElement.type === "search");
    return {
        nodeId,
        selectionEnd:
            isTextInput && typeof activeElement.selectionEnd === "number"
                ? activeElement.selectionEnd
                : null,
        selectionStart:
            isTextInput && typeof activeElement.selectionStart === "number"
                ? activeElement.selectionStart
                : null,
        testId,
    };
}

function createActionButton(documentObject, text, className, onClick) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.addEventListener("click", onClick);
    return button;
}

function createLabeledControl(documentObject, labelText) {
    const wrapper = documentObject.createElement("label");
    wrapper.className = "radial-editor-field";
    const span = documentObject.createElement("span");
    span.className = "radial-editor-field-label";
    span.textContent = labelText;
    wrapper.appendChild(span);
    return wrapper;
}

function createSvgNode(documentObject, tagName, className) {
    const element =
        typeof documentObject.createElementNS === "function"
            ? documentObject.createElementNS(SVG_NS, tagName)
            : documentObject.createElement(tagName);
    element.setAttribute("class", className);
    return element;
}

/**
 * Converts a `320x320` SVG viewBox coordinate into a responsive CSS percentage string.
 * @param {number} coordPx Coordinate in `PREVIEW_VIEWBOX_PX` space.
 * @returns {string}
 */
function formatCanvasPercent(coordPx) {
    const percent = (coordPx / PREVIEW_VIEWBOX_PX) * 100;
    return `${Number(percent.toFixed(4))}%`;
}

function populateActionSelect(selectElement, actions, currentActionId, rawFilter) {
    const query = rawFilter.trim().toLowerCase();
    const documentObject = selectElement.ownerDocument;
    const fragment = documentObject.createDocumentFragment();
    const hasCurrentAction =
        currentActionId.length > 0 && actions.some((action) => action.id === currentActionId);

    if (currentActionId.length > 0 && !hasCurrentAction) {
        const unavailable = documentObject.createElement("option");
        unavailable.value = currentActionId;
        unavailable.textContent = `[Unavailable] ${currentActionId}`;
        fragment.appendChild(unavailable);
    }

    for (const action of actions) {
        const isCurrent = action.id === currentActionId;
        if (
            query.length > 0 &&
            !isCurrent &&
            !action.title.toLowerCase().includes(query) &&
            !action.id.toLowerCase().includes(query) &&
            !action.category.toLowerCase().includes(query)
        ) {
            continue;
        }
        const opt = documentObject.createElement("option");
        opt.value = action.id;
        opt.textContent = `[${action.category}] ${action.title}`;
        fragment.appendChild(opt);
    }

    selectElement.replaceChildren(fragment);
    if (currentActionId.length > 0) {
        selectElement.value = currentActionId;
    }
}

/**
 * Resolves a fallback focus target when the previously focused control disappeared or became
 * disabled during a re-render (e.g. removing the last slice or moving a slice to the edge).
 * @param {HTMLElement} container Radial editor mount container.
 * @param {string | null} testId Previously focused `data-testid`.
 * @returns {HTMLElement | null}
 */
function resolveFallbackEditorFocus(container, testId) {
    /** @type {Array<string>} */
    let candidateIds = [];
    if (testId === "radial-editor-move-earlier-btn") {
        candidateIds = [
            "radial-editor-move-later-btn",
            "radial-editor-remove-btn",
            "radial-editor-add-action",
        ];
    } else if (testId === "radial-editor-move-later-btn") {
        candidateIds = [
            "radial-editor-move-earlier-btn",
            "radial-editor-remove-btn",
            "radial-editor-add-action",
        ];
    } else if (testId === "radial-editor-remove-btn") {
        candidateIds = ["radial-editor-add-action", "radial-editor-profile-select"];
    } else if (
        testId === "radial-editor-add-action" ||
        testId === "radial-editor-add-submenu" ||
        testId === "radial-editor-add-context" ||
        testId === "radial-editor-discard-btn"
    ) {
        candidateIds = ["radial-editor-save-btn", "radial-editor-profile-select"];
    }
    for (const candidateId of candidateIds) {
        const candidate = /** @type {any} */ (
            container.querySelector(`[data-testid="${candidateId}"]`)
        );
        if (candidate && !candidate.disabled) {
            return candidate;
        }
    }
    return null;
}

/**
 * Restores keyboard focus and text selection range inside `container` after DOM replacement.
 * @param {HTMLElement} container Radial editor mount container.
 * @param {{ nodeId: string | null, selectionEnd: number | null, selectionStart: number | null, testId: string | null } | null} capturedFocus Captured focus descriptor.
 */
function restoreFocusedEditorControl(container, capturedFocus) {
    if (capturedFocus === null) {
        return;
    }
    /** @type {any} */
    let target = null;
    if (capturedFocus.testId !== null) {
        const direct = /** @type {any} */ (
            container.querySelector(`[data-testid="${capturedFocus.testId}"]`)
        );
        if (direct && !direct.disabled) {
            target = direct;
        } else {
            target = resolveFallbackEditorFocus(container, capturedFocus.testId);
        }
    } else if (capturedFocus.nodeId !== null) {
        for (const candidate of container.querySelectorAll(".radial-editor-slice")) {
            if (candidate.getAttribute("data-node-id") === capturedFocus.nodeId) {
                target = candidate;
                break;
            }
        }
    }
    if (!target || typeof target.focus !== "function") {
        return;
    }
    target.focus();
    if (
        capturedFocus.selectionStart !== null &&
        capturedFocus.selectionEnd !== null &&
        target.tagName === "INPUT"
    ) {
        const maxLength = typeof target.value === "string" ? target.value.length : 0;
        const start = Math.max(0, Math.min(capturedFocus.selectionStart, maxLength));
        const end = Math.max(start, Math.min(capturedFocus.selectionEnd, maxLength));
        if (typeof target.setSelectionRange === "function") {
            try {
                target.setSelectionRange(start, end);
            } catch {
                // Ignore input types that reject selection ranges.
            }
        } else {
            target.selectionStart = start;
            target.selectionEnd = end;
        }
    }
}
