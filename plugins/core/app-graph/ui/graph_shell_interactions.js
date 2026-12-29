// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shell clipboard target, drag-and-drop target, entity-ID resolution, and node/canvas/export
 * context menu builders for the optional Core `app-graph` plugin.
 */

/** @typedef {import("./graph_model.js").GraphViewModel} GraphViewModel */
/** @typedef {import("./graph_model.js").GraphViewNode} GraphViewNode */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */

const BASE62_ENTITY_ID_PATTERN = /^[0-9A-Za-z]{10}$/;
const INTERLINK_ENTITY_ID_PATTERN = /\[\[([0-9A-Za-z]{10})(?:[:|\]]|$)/;

/**
 * Extracts a validated 10-character Base62 entity ID from a clipboard (`ClipboardReadResult`) or
 * drag-and-drop (`WindowTransferDropPayload`) payload (`stratomicon/nom-entity`,
 * `stratomicon/vault-files`, or `text/plain`), resolving `.nom` relative paths against loaded
 * graph nodes or the active vault snapshot.
 * @param {unknown} input Typed `dataByType` map, raw transfer payload, or string.
 * @param {{
 *   shell: Readonly<ShellPluginApi>,
 *   viewModel: GraphViewModel,
 * }} context Resolution context.
 * @returns {string | null}
 */
export function resolveEntityIdFromTransferData(input, context) {
    if (typeof input === "string") {
        return extractEntityIdFromText(input);
    }
    if (!input || typeof input !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (input);

    const directId = normalizeBase62Id(record.entityId ?? record.id);
    if (directId !== null) {
        return directId;
    }

    if (typeof record.relativePath === "string" && isNomPath(record.relativePath)) {
        const byPath = resolveEntityIdByRelativePath(record.relativePath, context);
        if (byPath !== null) {
            return byPath;
        }
    }

    if (Array.isArray(record.entries)) {
        const fromEntries = resolveEntityIdFromVaultEntries(record.entries, context);
        if (fromEntries !== null) {
            return fromEntries;
        }
    }

    const nomEntity = record["stratomicon/nom-entity"];
    if (nomEntity && typeof nomEntity === "object") {
        const resolved = resolveEntityIdFromTransferData(nomEntity, context);
        if (resolved !== null) {
            return resolved;
        }
    }

    const vaultFiles = record["stratomicon/vault-files"];
    if (vaultFiles && typeof vaultFiles === "object") {
        const resolved = resolveEntityIdFromTransferData(vaultFiles, context);
        if (resolved !== null) {
            return resolved;
        }
    }

    const plainText = record["text/plain"] ?? record.text;
    if (typeof plainText === "string") {
        const fromText = extractEntityIdFromText(plainText);
        if (fromText !== null) {
            return fromText;
        }
    }

    return null;
}

/**
 * Registers per-window unified Shell clipboard (`Ctrl+C` / `Ctrl+V`) and drag-and-drop targets
 * for an `app-graph:graph` window and returns a combined disposer.
 * @param {{
 *   getMode: () => "global" | "local",
 *   getSelectedNode: () => GraphViewNode | null,
 *   getViewModel: () => GraphViewModel,
 *   onDropEntityId: (entityId: string) => void,
 *   onPasteEntityId: (entityId: string) => void,
 *   shell: Readonly<ShellPluginApi>,
 *   stageElement: HTMLElement,
 *   windowShell: WindowShellApi,
 * }} options Registration bindings.
 * @returns {() => void}
 */
export function registerGraphShellTargets(options) {
    const {
        getMode,
        getSelectedNode,
        getViewModel,
        onDropEntityId,
        onPasteEntityId,
        shell,
        stageElement,
        windowShell,
    } = options;
    /** @type {Array<() => void>} */
    const disposers = [];

    if (typeof windowShell.registerClipboardTarget === "function") {
        disposers.push(
            windowShell.registerClipboardTarget({
                accepts: ["stratomicon/nom-entity", "stratomicon/vault-files", "text/plain"],
                onCopy: () => {
                    const selected = getSelectedNode();
                    if (!selected) {
                        return null;
                    }
                    return {
                        dataByType: {
                            "stratomicon/nom-entity": {
                                directive: selected.directive,
                                entityId: selected.id,
                                relativePath: selected.relativePath,
                                title: selected.displayLabel,
                            },
                            "text/plain": `[[${selected.id}]]`,
                        },
                        preview: {
                            count: 1,
                            icon: "graph",
                            label: selected.displayLabel,
                        },
                    };
                },
                onPaste: (payload) => {
                    const context = {
                        shell,
                        viewModel: getViewModel(),
                    };
                    const entityId =
                        resolveEntityIdFromTransferData(payload?.dataByType, context) ??
                        resolveEntityIdFromTransferData(payload?.payload, context) ??
                        resolveEntityIdFromTransferData(payload?.text, context);
                    if (entityId === null) {
                        return { accepted: false, effect: "none" };
                    }
                    onPasteEntityId(entityId);
                    return { accepted: true, effect: "copy" };
                },
            })
        );
    }

    if (typeof windowShell.registerDropTarget === "function") {
        disposers.push(
            windowShell.registerDropTarget({
                accepts: ["stratomicon/nom-entity", "stratomicon/vault-files"],
                onDragLeave: () => {
                    stageElement.classList.remove("is-drop-target");
                },
                onDragOver: (offer) => {
                    const types = Array.isArray(offer?.types) ? offer.types : [];
                    const acceptsOffer =
                        types.includes("stratomicon/nom-entity") ||
                        types.includes("stratomicon/vault-files");
                    if (!acceptsOffer) {
                        stageElement.classList.remove("is-drop-target");
                        return { accepted: false };
                    }
                    stageElement.classList.add("is-drop-target");
                    return {
                        accepted: true,
                        effect: "copy",
                        label: getMode() === "local" ? "Center local graph" : "Focus in graph",
                    };
                },
                onDrop: (transfer) => {
                    stageElement.classList.remove("is-drop-target");
                    const entityId = resolveEntityIdFromTransferData(transfer?.payload, {
                        shell,
                        viewModel: getViewModel(),
                    });
                    if (entityId === null) {
                        return { accepted: false };
                    }
                    onDropEntityId(entityId);
                    return { accepted: true, effect: "copy" };
                },
            })
        );
    }

    return () => {
        stageElement.classList.remove("is-drop-target");
        for (const runDisposer of disposers) {
            runDisposer();
        }
        disposers.length = 0;
    };
}

/**
 * Opens the empty-canvas context menu for quick graph view, physics, display, and export actions.
 * @param {{
 *   clientX: number,
 *   clientY: number,
 *   hasNodes: boolean,
 *   onExportPng: () => void,
 *   onExportSvg: (includeBackground: boolean) => void,
 *   onFitView: () => void,
 *   onToggleArrows: () => void,
 *   onToggleLabels: () => void,
 *   onToggleMode: () => void,
 *   onTogglePause: () => void,
 *   onUnpinAll: () => void,
 *   paused: boolean,
 *   pinnedCount: number,
 *   shell: Readonly<ShellPluginApi>,
 *   state: GraphWindowState,
 *   triggerEvent?: Event | null,
 *   windowId: string,
 * }} options Menu options.
 */
export function showGraphCanvasContextMenu(options) {
    const {
        clientX,
        clientY,
        hasNodes,
        onExportPng,
        onExportSvg,
        onFitView,
        onToggleArrows,
        onToggleLabels,
        onToggleMode,
        onTogglePause,
        onUnpinAll,
        paused,
        pinnedCount,
        shell,
        state,
        triggerEvent = null,
        windowId,
    } = options;

    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            icon: "maximize",
            label: "Fit view",
            onSelect: onFitView,
            shortLabel: "Fit",
        },
        {
            icon: "graph",
            label: state.mode === "local" ? "Switch to global graph" : "Switch to local graph",
            onSelect: onToggleMode,
            shortLabel: state.mode === "local" ? "Global" : "Local",
        },
        { type: "separator" },
        {
            icon: "clock",
            label: paused ? "Resume physics" : "Pause physics",
            onSelect: onTogglePause,
            shortLabel: paused ? "Resume" : "Pause",
        },
        {
            icon: state.showLabels ? "eye-off" : "eye",
            label: state.showLabels ? "Hide node labels" : "Show node labels",
            onSelect: onToggleLabels,
            shortLabel: "Labels",
        },
        {
            icon: "arrow-right",
            label: state.showArrows ? "Hide directional arrows" : "Show directional arrows",
            onSelect: onToggleArrows,
            shortLabel: "Arrows",
        },
    ];

    if (pinnedCount > 0) {
        items.push({
            icon: "pin",
            label: `Unpin all (${pinnedCount})`,
            onSelect: onUnpinAll,
            shortLabel: "Unpin all",
        });
    }

    if (hasNodes) {
        items.push(
            { type: "separator" },
            {
                actionId: "app-graph:canvas-export-png",
                icon: "download",
                label: "Export as PNG",
                onSelect: onExportPng,
                shortLabel: "PNG",
            },
            {
                actionId: "app-graph:canvas-export-svg",
                icon: "download",
                label: "Export as SVG",
                onSelect: () => onExportSvg(true),
                shortLabel: "SVG",
            }
        );
    }

    if (typeof shell.openContextMenu === "function") {
        shell.openContextMenu({
            clientX,
            clientY,
            context: [
                {
                    data: { mode: state.mode, windowId },
                    kind: "app-graph:canvas",
                    ownerData: {
                        exportPng: onExportPng,
                        exportSvg: () => onExportSvg(true),
                    },
                },
            ],
            items,
            trigger: triggerEvent,
        });
        return;
    }
    shell.showContextMenu(clientX, clientY, items);
}

/**
 * Opens a compact export format menu anchored near the header `Export` button.
 * @param {{
 *   anchorElement: HTMLElement,
 *   onExportPng: () => void,
 *   onExportSvg: (includeBackground: boolean) => void,
 *   shell: Readonly<ShellPluginApi>,
 * }} options Menu options.
 */
export function showGraphExportMenu(options) {
    const { anchorElement, onExportPng, onExportSvg, shell } = options;
    const rect =
        typeof anchorElement?.getBoundingClientRect === "function"
            ? anchorElement.getBoundingClientRect()
            : { bottom: 48, left: 240 };
    const clientX = Math.round(rect.left || 240);
    const clientY = Math.round((rect.bottom || 48) + 4);
    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            icon: "download",
            label: "Export as PNG",
            onSelect: onExportPng,
            shortLabel: "PNG",
        },
        {
            icon: "download",
            label: "Export as SVG",
            onSelect: () => onExportSvg(true),
            shortLabel: "SVG",
        },
        {
            icon: "download",
            label: "Export SVG (transparent)",
            onSelect: () => onExportSvg(false),
            shortLabel: "SVG clear",
        },
    ];
    if (typeof shell.openContextMenu === "function") {
        shell.openContextMenu({ clientX, clientY, context: null, items, trigger: null });
        return;
    }
    shell.showContextMenu(clientX, clientY, items);
}

/**
 * Opens the right-click context menu for a graph node (open, local focus, path finder, pin, copy).
 * @param {{
 *   clientX: number,
 *   clientY: number,
 *   node: GraphViewNode,
 *   onCopyInterlink: () => void,
 *   onFocusLocal: () => void,
 *   onOpenLocalNewWindow: () => void,
 *   onOpenNode: (options: { newWindow: boolean }) => void,
 *   onSetPathStart: () => void,
 *   onSetPathTarget: () => void,
 *   onTogglePin: () => void,
 *   pathStartNodeId: string | null,
 *   pinned: boolean,
 *   shell: Readonly<ShellPluginApi>,
 *   triggerEvent?: Event | null,
 *   windowId: string,
 * }} options Node menu options.
 */
export function showGraphNodeContextMenu(options) {
    const {
        clientX,
        clientY,
        node,
        onCopyInterlink,
        onFocusLocal,
        onOpenLocalNewWindow,
        onOpenNode,
        onSetPathStart,
        onSetPathTarget,
        onTogglePin,
        pathStartNodeId,
        pinned,
        shell,
        triggerEvent = null,
        windowId,
    } = options;

    /** @type {Array<ContextMenuItem>} */
    const items = [
        {
            actionId: "app-graph:node-open",
            icon: "file-text",
            label: "Open document",
            onSelect: () => onOpenNode({ newWindow: false }),
            shortLabel: "Open",
        },
        {
            actionId: "app-graph:node-open-new-window",
            icon: "external-link",
            label: "Open in new window",
            onSelect: () => onOpenNode({ newWindow: true }),
            shortLabel: "New window",
        },
        { type: "separator" },
        {
            actionId: "app-graph:node-focus-local",
            icon: "graph",
            label: "Focus local graph here",
            onSelect: onFocusLocal,
            shortLabel: "Focus local",
        },
        {
            actionId: "app-graph:node-open-local-new-window",
            icon: "graph",
            label: "Open local graph in new window",
            onSelect: onOpenLocalNewWindow,
            shortLabel: "Local graph",
        },
        { type: "separator" },
        {
            actionId: "app-graph:node-path-start",
            icon: "path",
            label: "Set path start",
            onSelect: onSetPathStart,
            shortLabel: "Path start",
        },
    ];

    if (pathStartNodeId !== null && pathStartNodeId !== node.id) {
        items.push({
            actionId: "app-graph:node-path-target",
            icon: "path",
            label: "Find path to here",
            onSelect: onSetPathTarget,
            shortLabel: "Find path",
        });
    }

    items.push(
        { type: "separator" },
        {
            actionId: "app-graph:node-toggle-pin",
            icon: "bookmark",
            label: pinned ? "Unpin position" : "Pin position",
            onSelect: onTogglePin,
            shortLabel: pinned ? "Unpin" : "Pin",
        },
        {
            actionId: "app-graph:node-copy-interlink",
            icon: "link",
            label: "Copy interlink",
            onSelect: onCopyInterlink,
            shortLabel: "Copy link",
        }
    );

    if (typeof shell.openContextMenu === "function") {
        shell.openContextMenu({
            clientX,
            clientY,
            context: [
                {
                    data: {
                        entityId: node.id,
                        hasPathStart: pathStartNodeId !== null && pathStartNodeId !== node.id,
                        pinned,
                        relativePath: node.relativePath ?? null,
                        windowId,
                    },
                    kind: "graph-node",
                    ownerData: {
                        focusLocalOnNode: onFocusLocal,
                        setPathStart: onSetPathStart,
                        setPathTarget: onSetPathTarget,
                        togglePin: onTogglePin,
                    },
                },
                {
                    data: {
                        directive: node.directive ?? null,
                        entityId: node.id,
                        relativePath: node.relativePath ?? null,
                        windowId,
                    },
                    kind: "nom-entity",
                },
            ],
            items,
            trigger: triggerEvent,
        });
        return;
    }
    shell.showContextMenu(clientX, clientY, items);
}

function extractEntityIdFromText(rawText) {
    const trimmed = rawText.trim();
    if (trimmed.length === 0) {
        return null;
    }
    if (BASE62_ENTITY_ID_PATTERN.test(trimmed)) {
        return trimmed;
    }
    const interlinkMatch = INTERLINK_ENTITY_ID_PATTERN.exec(trimmed);
    return interlinkMatch ? interlinkMatch[1] : null;
}

function isNomPath(relativePath) {
    return relativePath.trim().toLowerCase().endsWith(".nom");
}

function normalizeBase62Id(candidate) {
    if (typeof candidate !== "string") {
        return null;
    }
    const trimmed = candidate.trim();
    return BASE62_ENTITY_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function resolveEntityIdFromVaultEntries(entries, context) {
    for (const entry of entries) {
        if (!entry || typeof entry !== "object" || entry.isDir === true || entry.kind === "folder") {
            continue;
        }
        const directId = normalizeBase62Id(entry.entityId);
        if (directId !== null) {
            return directId;
        }
        if (typeof entry.relativePath === "string" && isNomPath(entry.relativePath)) {
            const byPath = resolveEntityIdByRelativePath(entry.relativePath, context);
            if (byPath !== null) {
                return byPath;
            }
        }
    }
    return null;
}

function resolveEntityIdByRelativePath(rawRelativePath, context) {
    const targetLower = rawRelativePath.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (targetLower.length === 0) {
        return null;
    }
    for (const node of context.viewModel.snapshotNodeById.values()) {
        if (node.relativePath.replace(/\\/g, "/").toLowerCase() === targetLower) {
            return node.id;
        }
    }
    const snapshot =
        typeof context.shell.getVaultSnapshot === "function"
            ? context.shell.getVaultSnapshot()
            : null;
    if (snapshot && Array.isArray(snapshot.entities)) {
        for (const entity of snapshot.entities) {
            if (
                entity &&
                typeof entity.id === "string" &&
                typeof entity.relativePath === "string" &&
                entity.relativePath.replace(/\\/g, "/").toLowerCase() === targetLower
            ) {
                return entity.id;
            }
        }
    }
    return null;
}
